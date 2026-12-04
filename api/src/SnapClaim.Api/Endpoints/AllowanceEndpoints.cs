using Dapper;
using Npgsql;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>
/// The daily allowance, day by day. The person sees their own month and asks
/// for a day to be paid as offsite; their approvers decide that in the
/// approvals queue like any claim. An administrator sees anyone's month and
/// may set where a day is paid at directly.
/// </summary>
public static class AllowanceEndpoints
{
    public sealed record OffsiteRequest(DateOnly Day, string? Note);
    public sealed record CancelRequest(DateOnly Day);
    public sealed record SetDayRequest(DateOnly Day, string Place, string? Note);

    private sealed class Person
    {
        public string Role { get; set; } = "";
        public string FullName { get; set; } = "";
    }

    private sealed class Entry
    {
        public Guid Id { get; set; }
        public string Status { get; set; } = "";
        public string Place { get; set; } = "home";
        public decimal Amount { get; set; }
        public decimal? AmountHome { get; set; }
        public string? OffsiteStatus { get; set; }
    }

    private static Task<Entry?> EntryFor(NpgsqlConnection conn, NpgsqlTransaction tx, Guid employeeId, DateOnly day)
        => conn.QuerySingleOrDefaultAsync<Entry>(
            "SELECT id, status::text AS status, place, amount, amount_home, offsite_status FROM claim WHERE employee_id = @employeeId AND kind = 'allowance' AND spent_on = @day FOR UPDATE",
            new { employeeId, day }, tx);

    /// <summary>A day that has no entry of its own (a Sunday that is not paid, or a person with no home amount), written as an offsite day.</summary>
    private static async Task<Guid> AddOffsiteDay(NpgsqlConnection conn, NpgsqlTransaction tx, Guid companyId, Guid employeeId, DateOnly day, decimal rate, string? note, bool approved)
        => await conn.ExecuteScalarAsync<Guid>("""
            INSERT INTO claim(company_id, employee_id, kind, title, category_id, spent_on, currency, amount, amount_home, place, status, submitted_at, decided_at, offsite_status, offsite_amount, offsite_note)
            SELECT @companyId, @employeeId, 'allowance', 'Daily allowance', @categoryId, @day, co.currency, @rate, NULL, 'offsite',
                   @status::claim_status, now(), CASE WHEN @approved THEN now() END, @offsite, @rate, @note
            FROM company co WHERE co.id = @companyId
            RETURNING id
            """, new { companyId, employeeId, categoryId = await Allowances.Category(conn, companyId, tx), day, rate, note, approved, status = approved ? "approved" : "submitted", offsite = approved ? "approved" : "requested" }, tx);

    private static void CheckDay(DateOnly day, DateOnly today, Allowances.Settings settings)
    {
        if (day > today) throw ApiException.Validation("That day has not come yet");
        if (day < Allowances.Earliest(settings, today)) throw ApiException.Validation($"That day is too far back; the earliest is {Allowances.Earliest(settings, today):d MMM yyyy}");
    }

    public static void Map(RouteGroupBuilder api)
    {
        var mine = api.MapGroup("/allowance").RequireAuthorization(Policies.User);
        var people = api.MapGroup("/admin").RequireAuthorization(Policies.Reviewer);

        // My own month.
        mine.MapGet("/", async (string? period, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            return Results.Ok(await Allowances.View(conn, me.CompanyId, me.UserId, period, canRule: false, own: true));
        });

        // "I was offsite that day": the day stays at the home amount until my approvers approve it.
        mine.MapPost("/offsite", async (OffsiteRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var note = req.Note?.Trim();
            if (string.IsNullOrEmpty(note)) throw ApiException.Validation("Say where you went, so your approver knows what they are approving");
            if (note.Length > 300) throw ApiException.Validation("Keep it under 300 characters");

            await using var conn = await db.Open();
            var settings = await Allowances.Of(conn, me.UserId);
            if (!settings.Offsite) throw ApiException.Conflict("no_offsite_amount", "No offsite amount is set for you. Ask an administrator.");
            var rate = settings.DailyAllowanceOffsite!.Value;
            CheckDay(req.Day, await Allowances.Today(conn, me.CompanyId), settings);

            await using var tx = await conn.BeginTransactionAsync();
            var entry = await EntryFor(conn, tx, me.UserId, req.Day);
            Guid id;
            if (entry is null)
                id = await AddOffsiteDay(conn, tx, me.CompanyId, me.UserId, req.Day, rate, note, approved: false);
            else
            {
                id = entry.Id;
                if (entry.Status == "cleared") throw ApiException.Conflict("cleared", "That day was already cleared when its month was closed");
                if (entry.OffsiteStatus == "requested") throw ApiException.Conflict("already_asked", "You have already asked for that day; it is with your approver");
                if (entry.Status == "approved" && entry.Place == "offsite") throw ApiException.Conflict("already_offsite", "That day is already paid as offsite");
                // An entry with a home amount that is rejected was un-approved by an administrator; one without was an earlier ask that was refused, and may be asked again.
                if (entry.Status == "rejected" && entry.AmountHome is not null) throw ApiException.Conflict("unapproved", "That day was un-approved. Ask an administrator to approve it again first.");
                await conn.ExecuteAsync("""
                    UPDATE claim SET offsite_status = 'requested', offsite_amount = @rate, offsite_note = @note, offsite_reply = NULL, updated_at = now(),
                                     status = CASE WHEN amount_home IS NULL THEN 'submitted'::claim_status ELSE status END,
                                     amount = CASE WHEN amount_home IS NULL THEN @rate ELSE amount END,
                                     submitted_at = CASE WHEN amount_home IS NULL THEN now() ELSE submitted_at END
                    WHERE id = @id
                    """, new { id, rate, note }, tx);
            }

            // Someone whose claims need no approval: the day is offsite from this moment.
            if (await Approvals.IsAutomatic(conn, me.UserId, tx))
            {
                await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id", new { id }, tx);
                await ClaimEndpoints.Event(conn, tx, id, me.UserId, "offsite_asked", note, http: http);
                await Approvals.ApproveAutomatically(conn, tx, claimId: id);
                await Audit.Log(conn, tx, http, me, "allowance.offsite_ask", "claim", id, $"Marked {req.Day:d MMM yyyy} as an offsite day ({rate:0.##}): {note}; approved automatically", new { day = req.Day, rate, note, levels = 0, automatic = true });
                await tx.CommitAsync();
                return Results.Ok(await Allowances.View(conn, me.CompanyId, me.UserId, req.Day.ToString("yyyy-MM"), canRule: false, own: true));
            }
            // The ask goes through the person's approvers in order, like a claim. With none it waits for a super admin, if there is another one.
            var levels = await Approvals.Start(conn, tx, id, me.UserId);
            if (levels == 0 && !await conn.ExecuteScalarAsync<bool>(
                    "SELECT EXISTS(SELECT 1 FROM app_user WHERE company_id = @companyId AND role = 'super_admin' AND is_active AND id <> @userId)", new { companyId = me.CompanyId, userId = me.UserId }, tx))
                throw ApiException.Conflict("no_approver", "Nobody is set to approve for you yet. Approvers are named under People; ask an administrator if you cannot change yours.");
            var first = levels == 0 ? null : await conn.ExecuteScalarAsync<string?>(
                "SELECT a.full_name FROM claim_approval s JOIN app_user a ON a.id = s.approver_id WHERE s.claim_id = @id AND s.level = 1", new { id }, tx);
            await ClaimEndpoints.Event(conn, tx, id, me.UserId, "offsite_asked", first is null ? note : $"{note}. Goes to {first}{(levels > 1 ? $" first; {levels} approvals in all" : "")}.", http: http);
            await Audit.Log(conn, tx, http, me, "allowance.offsite_ask", "claim", id, $"Asked for {req.Day:d MMM yyyy} to be paid as an offsite day ({rate:0.##}): {note}", new { day = req.Day, rate, note, levels });
            await tx.CommitAsync();
            return Results.Ok(await Allowances.View(conn, me.CompanyId, me.UserId, req.Day.ToString("yyyy-MM"), canRule: false, own: true));
        });

        // Take the ask back before it is decided.
        mine.MapPost("/offsite/cancel", async (CancelRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var entry = await EntryFor(conn, tx, me.UserId, req.Day);
            if (entry is null || entry.OffsiteStatus != "requested") throw ApiException.Conflict("not_asked", "There is no ask for that day waiting to be decided");
            await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id", new { id = entry.Id }, tx);
            if (entry.AmountHome is null)
                // The day existed only because of the ask.
                await conn.ExecuteAsync("DELETE FROM claim WHERE id = @id", new { id = entry.Id }, tx);
            else
            {
                await conn.ExecuteAsync("UPDATE claim SET offsite_status = NULL, offsite_amount = NULL, offsite_note = NULL, offsite_reply = NULL, updated_at = now() WHERE id = @id", new { id = entry.Id }, tx);
                await ClaimEndpoints.Event(conn, tx, entry.Id, me.UserId, "offsite_withdrawn", null, http: http);
            }
            await Audit.Log(conn, tx, http, me, "allowance.offsite_cancel", "claim", entry.Id, $"Took back the ask to have {req.Day:d MMM yyyy} paid as an offsite day", new { day = req.Day });
            await tx.CommitAsync();
            return Results.Ok(await Allowances.View(conn, me.CompanyId, me.UserId, req.Day.ToString("yyyy-MM"), canRule: false, own: true));
        });

        // One person's month, for the calendar under People.
        people.MapGet("/users/{id:guid}/allowance", async (Guid id, string? period, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var role = await conn.ExecuteScalarAsync<string?>("SELECT role::text FROM app_user WHERE id = @id AND company_id = @companyId", new { id, companyId = me.CompanyId })
                ?? throw ApiException.NotFound("User");
            return Results.Ok(await Allowances.View(conn, me.CompanyId, id, period, canRule: me.MayAssign(role), own: false));
        });

        // An administrator sets where a day is paid at, with no approval: offsite (adding the day if it has no entry) or back to home.
        people.MapPost("/users/{id:guid}/allowance/day", async (Guid id, SetDayRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            if (req.Place is not ("home" or "offsite")) throw ApiException.Validation("place must be home or offsite");
            await using var conn = await db.Open();
            var who = await conn.QuerySingleOrDefaultAsync<Person>("SELECT role::text AS role, full_name FROM app_user WHERE id = @id AND company_id = @companyId", new { id, companyId = me.CompanyId })
                ?? throw ApiException.NotFound("User");
            me.RequireMayManage(who.Role);
            var person = (role: who.Role, name: who.FullName);
            var settings = await Allowances.Of(conn, id);
            var note = string.IsNullOrWhiteSpace(req.Note) ? null : req.Note.Trim();

            await using var tx = await conn.BeginTransactionAsync();
            var entry = await EntryFor(conn, tx, id, req.Day);
            if (entry?.Status == "cleared") throw ApiException.Conflict("cleared", "That day was already cleared when its month was closed");
            Guid? claimId = entry?.Id;
            if (req.Place == "offsite")
            {
                if (!settings.Offsite) throw ApiException.Conflict("no_offsite_amount", $"No offsite amount is set for {person.name}. Set one first.");
                var rate = settings.DailyAllowanceOffsite!.Value;
                if (entry is null)
                {
                    CheckDay(req.Day, await Allowances.Today(conn, me.CompanyId), settings);
                    claimId = await AddOffsiteDay(conn, tx, me.CompanyId, id, req.Day, rate, note, approved: true);
                }
                else
                {
                    if (entry.Status == "rejected" && entry.AmountHome is not null) throw ApiException.Conflict("unapproved", "That day is un-approved. Approve it again first.");
                    await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id AND status = 'pending'", new { id = entry.Id }, tx);
                    await conn.ExecuteAsync("""
                        UPDATE claim SET place = 'offsite', amount = @rate, offsite_status = 'approved', offsite_amount = @rate, offsite_note = coalesce(@note, offsite_note), offsite_reply = NULL,
                                         status = 'approved', decided_by = @userId, decided_at = now(), updated_at = now()
                        WHERE id = @id
                        """, new { id = entry.Id, rate, note, userId = me.UserId }, tx);
                }
                await ClaimEndpoints.Event(conn, tx, claimId!.Value, me.UserId, "offsite_set", note, http: http);
                await Audit.Log(conn, tx, http, me, "allowance.set_offsite", "claim", claimId, $"Set {person.name}'s {req.Day:d MMM yyyy} to an offsite day ({rate:0.##})", new { day = req.Day, rate, note });
            }
            else
            {
                if (entry is null || (entry.Place != "offsite" && entry.OffsiteStatus != "requested")) throw ApiException.Conflict("already_home", "That day is not an offsite day");
                await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id AND status = 'pending'", new { id = entry.Id }, tx);
                if (entry.AmountHome is null)
                {
                    // No home allowance that day, so without the offsite amount there is nothing left to keep.
                    await conn.ExecuteAsync("DELETE FROM claim WHERE id = @id", new { id = entry.Id }, tx);
                    claimId = null;
                }
                else
                {
                    await conn.ExecuteAsync("""
                        UPDATE claim SET place = 'home', amount = amount_home, offsite_status = NULL, offsite_amount = NULL, offsite_reply = NULL, updated_at = now() WHERE id = @id
                        """, new { id = entry.Id }, tx);
                    await ClaimEndpoints.Event(conn, tx, entry.Id, me.UserId, "home_set", note, http: http);
                }
                await Audit.Log(conn, tx, http, me, "allowance.set_home", "user", id, $"Set {person.name}'s {req.Day:d MMM yyyy} back to the home amount", new { day = req.Day, note });
            }
            await tx.CommitAsync();
            return Results.Ok(await Allowances.View(conn, me.CompanyId, id, req.Day.ToString("yyyy-MM"), canRule: true, own: false));
        });
    }
}

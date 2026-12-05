using Dapper;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>
/// Approval in levels: the queue of claims waiting at the caller's level, and
/// batch decisions. An approval moves a claim to its next level, or approves it
/// when that was the last; a rejection at any level sends it back.
/// </summary>
public static class ApprovalEndpoints
{
    public sealed record DecideRequest(List<Guid> ClaimIds, string Decision, string? Note);

    public static void Map(RouteGroupBuilder api)
    {
        var g = api.MapGroup("/approvals").RequireAuthorization(Policies.Approver);

        // The queue: claims waiting at the caller's own level. The super admin also gets the rest of the
        // company's waiting claims, each marked with whose level it is at, because they may step in.
        g.MapGet("/", async (HttpContext http, Db db, string? period, Guid? employeeId) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            // Days asked to be paid as offsite wait here beside submitted claims.
            var where = $"WHERE c.company_id = @companyId AND {ClaimEndpoints.OpenSql} AND c.employee_id <> @userId" + (me.DecidesAll ? "" : " AND w.approver_id = @userId")
                + (period is null ? "" : " AND c.period = @period") + (employeeId is null ? "" : " AND c.employee_id = @employeeId");
            var rows = await conn.QueryAsync<ClaimEndpoints.ClaimRow>(ClaimEndpoints.ClaimSql + " " + where + " ORDER BY c.submitted_at", new { companyId = me.CompanyId, userId = me.UserId, period, employeeId });
            var list = rows.ToList();
            // Theirs to decide in the ordinary way: at their level, or at nobody's (a claim with no approvers waits for a super admin).
            var mine = list.Where(c => c.WaitingOn == me.UserId || c.WaitingOn is null).ToList();
            return Results.Ok(new
            {
                items = await ClaimEndpoints.ShapeAll(conn, me, list),
                total = mine.Count,
                total_amount = mine.Sum(c => c.AskedAmount),
                flagged = mine.Count(c => c.PolicyFlags != "[]"),
                // Waiting on another approver; only a super admin sees these here.
                elsewhere = list.Count - mine.Count,
            });
        });

        // The super admin's register of claims above their limits: those waiting to be allowed or rejected (ready
        // counts the ones their approvers are done with), those allowed as exceptions, and those rejected.
        g.MapGet("/over-limit", async (HttpContext http, Db db, string? state) =>
        {
            var me = Current.From(http.User);
            me.RequireSuperAdmin();
            const string waiting = "(c.over_limit AND c.status = 'submitted' AND c.exception_at IS NULL)";
            const string allowed = "(c.exception_at IS NOT NULL AND c.status IN ('submitted', 'approved', 'cleared'))";
            const string rejected = "(c.over_limit AND c.status = 'rejected')";
            var (filter, order) = (state ?? "waiting") switch
            {
                "waiting" => (waiting, "c.submitted_at"),
                "allowed" => (allowed, "c.exception_at DESC"),
                "rejected" => (rejected, "c.decided_at DESC NULLS LAST"),
                _ => throw ApiException.Validation("state must be waiting, allowed or rejected"),
            };
            await using var conn = await db.Open();
            var args = new { companyId = me.CompanyId, userId = me.UserId };
            var rows = (await conn.QueryAsync<ClaimEndpoints.ClaimRow>(ClaimEndpoints.ClaimSql + $" WHERE c.company_id = @companyId AND c.employee_id <> @userId AND {filter} ORDER BY {order} LIMIT 300", args)).ToList();
            var counts = await conn.QuerySingleAsync<(int waiting, int ready, int allowed, int rejected)>($"""
                SELECT count(*) FILTER (WHERE {waiting})::int AS waiting,
                       count(*) FILTER (WHERE {waiting} AND NOT EXISTS (SELECT 1 FROM claim_approval s WHERE s.claim_id = c.id AND s.status = 'pending'))::int AS ready,
                       count(*) FILTER (WHERE {allowed})::int AS allowed,
                       count(*) FILTER (WHERE {rejected})::int AS rejected
                FROM claim c WHERE c.company_id = @companyId AND c.employee_id <> @userId
                """, args);
            return Results.Ok(new
            {
                items = await ClaimEndpoints.ShapeAll(conn, me, rows),
                counts.waiting, counts.ready, counts.allowed, counts.rejected,
                total_amount = rows.Sum(c => c.Amount),
            });
        });

        g.MapPost("/decide", async (DecideRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            if (req.ClaimIds is null || req.ClaimIds.Count == 0) throw ApiException.Validation("claim_ids required");
            if (req.Decision is not ("approve" or "reject")) throw ApiException.Validation("decision must be approve or reject");
            if (req.Decision == "reject" && string.IsNullOrWhiteSpace(req.Note)) throw ApiException.Validation("A note is required when rejecting");
            var note = string.IsNullOrWhiteSpace(req.Note) ? null : req.Note.Trim();

            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var decided = new List<Guid>();
            var forwarded = new List<object>();
            var skipped = new List<object>();
            foreach (var id in req.ClaimIds.Distinct())
            {
                var claim = await conn.QuerySingleOrDefaultAsync<ClaimEndpoints.ClaimRow>(ClaimEndpoints.ClaimSql + " WHERE c.id = @id AND c.company_id = @companyId FOR UPDATE OF c", new { id, companyId = me.CompanyId }, tx);
                if (claim is null) { skipped.Add(new { id, reason = "not_found" }); continue; }
                if (!claim.Open) { skipped.Add(new { id, reason = $"status_{claim.Status}" }); continue; }
                if (claim.EmployeeId == me.UserId) { skipped.Add(new { id, reason = "own_claim" }); continue; }
                if (!me.MayDecide(claim.EmployeeId, claim.WaitingOn)) { skipped.Add(new { id, reason = "not_your_turn" }); continue; }

                // "Level 2 of 3", and whose level it was when the super admin stood in for them.
                var at = claim.WaitingLevel;
                var where = at is null || claim.ApprovalLevels < 2 ? null : $"level {at} of {claim.ApprovalLevels}";
                var standIn = at is not null && claim.WaitingOn != me.UserId ? $"for {claim.WaitingOnName}" : null;
                var place = string.Join(", ", new[] { where, standIn }.Where(p => p is not null));
                var args = new { id, at, userId = me.UserId, note };
                // What is being decided, for the audit trail: a claim, or a day asked to be paid as offsite.
                var asked = claim.IsOffsiteAsk;
                var what = asked
                    ? $"{claim.EmployeeName}'s offsite day {claim.SpentOn:d MMM yyyy} for {claim.AskedAmount:0.##}"
                    : $"claim #{claim.ClaimNo} \"{claim.Title}\" of {claim.EmployeeName} for {claim.Amount:0.##}";

                if (req.Decision == "reject")
                {
                    if (at is not null)
                        await conn.ExecuteAsync("UPDATE claim_approval SET status = 'rejected', decided_by = @userId, decided_at = now(), note = @note WHERE claim_id = @id AND level = @at", args, tx);
                    if (!asked)
                        await conn.ExecuteAsync("UPDATE claim SET status = 'rejected', decided_by = @userId, decided_at = now(), decision_note = @note, updated_at = now() WHERE id = @id", args, tx);
                    else
                        // The day stays as it was, at the home amount. A day that existed only for the ask (no home amount) has nothing to fall back to.
                        await conn.ExecuteAsync("""
                            UPDATE claim SET offsite_status = 'rejected', offsite_reply = @note, updated_at = now(),
                                             status = CASE WHEN amount_home IS NULL THEN 'rejected'::claim_status ELSE status END,
                                             decided_by = CASE WHEN amount_home IS NULL THEN @userId ELSE decided_by END,
                                             decided_at = CASE WHEN amount_home IS NULL THEN now() ELSE decided_at END,
                                             decision_note = CASE WHEN amount_home IS NULL THEN @note ELSE decision_note END
                            WHERE id = @id
                            """, args, tx);
                    await ClaimEndpoints.Event(conn, tx, id, me.UserId, asked ? "offsite_rejected" : "rejected", place.Length == 0 ? note : $"{Sentence(place)} {note}", http: http);
                    await Audit.Log(conn, tx, http, me, "approval.reject", "claim", id, $"Rejected {what}{(place.Length == 0 ? "" : $" ({place})")}", new { note, level = at, levels = claim.ApprovalLevels, offsite = asked });
                    decided.Add(id);
                    continue;
                }

                // Above its limit and not yet allowed: its approvers approve it as usual, but it is not approved for
                // good without the super admin, who has to say why it is allowed.
                var last = !asked && claim.Held && Approvals.IsLast(await Approvals.Steps(conn, id, tx), me.UserId);
                if (last && me.IsSuperAdmin && note is null) { skipped.Add(new { id, reason = "needs_exception" }); continue; }
                var allowing = last && me.IsSuperAdmin;
                if (allowing)
                {
                    // What they wrote is the reason for the exception; it is kept there, not where the person who filed the claim reads it.
                    await ClaimEndpoints.AllowException(conn, tx, me, claim, note!, http);
                    args = new { id, at, userId = me.UserId, note = (string?)null };
                }
                var shown = allowing ? null : note;

                Approvals.Step? next = null;
                if (at is not null)
                {
                    await conn.ExecuteAsync("UPDATE claim_approval SET status = 'approved', decided_by = @userId, decided_at = now(), note = @note WHERE claim_id = @id AND level = @at", args, tx);
                    // If the level after it is their own, this approval covers that too.
                    await conn.ExecuteAsync("""
                        UPDATE claim_approval SET status = 'approved', decided_by = @userId, decided_at = now()
                        WHERE claim_id = @id AND status = 'pending' AND approver_id = @userId
                          AND level = (SELECT min(level) FROM claim_approval WHERE claim_id = @id AND status = 'pending')
                        """, args, tx);
                    next = (await Approvals.Steps(conn, id, tx)).FirstOrDefault(s => s.Status == "pending");
                }

                if (next is null && last && !allowing)
                {
                    // Every approver has approved it. With no level left it waits for the super admin, as a claim with no approvers does.
                    await conn.ExecuteAsync("UPDATE claim SET updated_at = now() WHERE id = @id", args, tx);
                    await ClaimEndpoints.Event(conn, tx, id, me.UserId, "level_approved", Said(place, "Goes to the super admin next.", note), http: http);
                    await Audit.Log(conn, tx, http, me, "approval.approve_level", "claim", id, $"Approved {what}{(place.Length == 0 ? "" : $" ({place})")}; it is above its limit and waits for the super admin", new { note, level = at, levels = claim.ApprovalLevels, next = "super admin", over_limit = true });
                    forwarded.Add(new { id, to = "the super admin", level = (int?)null });
                }
                else if (next is null)
                {
                    // For a day asked to be paid as offsite, approving it for good is what gives it the offsite amount.
                    await conn.ExecuteAsync($"UPDATE claim SET status = 'approved', decided_by = @userId, decided_at = now(), decision_note = @note, updated_at = now(), {Allowances.GrantSql} WHERE id = @id", args, tx);
                    await ClaimEndpoints.Event(conn, tx, id, me.UserId, asked ? "offsite_approved" : "approved", Said(place, null, shown), http: http);
                    await Audit.Log(conn, tx, http, me, "approval.approve", "claim", id, $"Approved {what}{(place.Length == 0 ? "" : $" ({place})")}{(allowing ? " as an exception" : "")}", new { note, level = at, levels = claim.ApprovalLevels, offsite = asked, exception = allowing });
                }
                else
                {
                    await conn.ExecuteAsync("UPDATE claim SET updated_at = now() WHERE id = @id", args, tx);
                    await ClaimEndpoints.Event(conn, tx, id, me.UserId, "level_approved", Said(place, $"Goes to {next.ApproverName} next.", note), http: http);
                    await Audit.Log(conn, tx, http, me, "approval.approve_level", "claim", id, $"Approved {what} ({place}); it goes to {next.ApproverName} next", new { note, level = at, levels = claim.ApprovalLevels, next = next.ApproverName, offsite = asked });
                    forwarded.Add(new { id, to = next.ApproverName, level = next.Level });
                }
                decided.Add(id);
            }
            await tx.CommitAsync();
            // decided: every claim this call acted on. forwarded: those of them that now wait at a later level.
            return Results.Ok(new { decided, forwarded, skipped });
        });
    }

    private static string Sentence(string text) => char.ToUpperInvariant(text[0]) + text[1..] + ".";

    /// <summary>A claim event's note: where in the order it happened, where the claim goes next, and what the approver wrote.</summary>
    private static string? Said(string place, string? next, string? note)
    {
        var parts = new[] { place.Length == 0 ? null : Sentence(place), next, note }.Where(p => p is not null).ToList();
        return parts.Count == 0 ? null : string.Join(" ", parts);
    }
}

using Dapper;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>Company administration: people and who approves their claims, categories and the spending policy.</summary>
public static class AdminEndpoints
{
    /// <summary>ApproverIds is who approves this person's claims, in order. ManagerId is what older copies of the app send: the first approver only.</summary>
    /// <para>
    /// DailyAllowance is the amount per day: 0 turns it off, and leaving it out
    /// leaves it as it is (older copies of the app do not send it). DaSundays
    /// says whether Sundays are paid; DaFrom is the first day the settings
    /// apply to, today if not given.
    /// </para>
    public sealed record UserInput(string Email, string FullName, string Role, Guid? ManagerId, string? EmployeeCode, string? Department, string? Password, bool? IsActive, List<Guid>? ApproverIds,
        decimal? DailyAllowance, bool? DaSundays, DateOnly? DaFrom);
    public sealed record ResetPasswordRequest(string NewPassword);
    public sealed record CategoryInput(string Code, string Name, string? Icon, int? SortOrder, bool? IsActive);
    public sealed record RuleInput(Guid? CategoryId, decimal? MaxPerClaim, decimal? MaxPerMonth, decimal? ReceiptRequiredAbove, int? MaxDaysToSubmit, string? Notes);

    public static void Map(RouteGroupBuilder api)
    {
        // People list is visible to approvers too (to filter the queue); writes are admin-only.
        api.MapGet("/users", async (HttpContext http, Db db, bool? includeInactive) =>
        {
            var me = Current.From(http.User);
            me.RequireApprover();
            await using var conn = await db.Open();
            // Only the people who can reset a password see who has asked for one.
            var rows = await conn.QueryAsync<AuthEndpoints.UserRow>((me.IsReviewer ? AuthEndpoints.UserWithResetSql : AuthEndpoints.UserSql) + " WHERE u.company_id = @companyId" + (includeInactive == true ? "" : " AND u.is_active") + " ORDER BY u.full_name", new { companyId = me.CompanyId });
            return Results.Ok(new { items = rows.Select(AuthEndpoints.Profile) });
        }).RequireAuthorization(Policies.User);

        // People: admins onboard and look after employees and approvers; only the super
        // admin creates or changes admins and super admins. Categories and the policy stay super-admin.
        var people = api.MapGroup("/admin").RequireAuthorization(Policies.Reviewer);
        var g = api.MapGroup("/admin").RequireAuthorization(Policies.SuperAdmin);

        people.MapPost("/users", async (UserInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            ValidateUser(input, creating: true);
            me.RequireMayAssign(input.Role);
            await using var conn = await db.Open();
            List<Guid> chain = input.ApproverIds ?? (input.ManagerId is { } m ? [m] : []);
            await Approvals.Check(conn, me.CompanyId, null, chain);
            var allowance = await AllowanceFor(conn, me.CompanyId, input, new Allowances.Settings(), reactivated: false);
            if (await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM app_user WHERE email = @email)", new { email = input.Email.Trim() }))
                throw ApiException.Conflict("email_taken", "A user with this email already exists");
            await using var tx = await conn.BeginTransactionAsync();
            var id = await conn.ExecuteScalarAsync<Guid>("""
                INSERT INTO app_user(company_id, email, full_name, employee_code, department, password_hash, role, daily_allowance, da_sundays, da_from)
                VALUES (@companyId, @email, @name, @code, @dept, @hash, @role::user_role, @allowance, @sundays, @from) RETURNING id
                """, new { companyId = me.CompanyId, email = input.Email.Trim(), name = input.FullName.Trim(), code = input.EmployeeCode?.Trim(), dept = input.Department?.Trim(), hash = Bootstrap.Hash(input.Password!), role = input.Role,
                           allowance = allowance.DailyAllowance, sundays = allowance.DaSundays, from = allowance.DaFrom }, tx);
            await Approvals.Save(conn, tx, id, chain, me.UserId);
            await Audit.Log(conn, tx, http, me, "user.create", "user", id, $"Added {input.FullName.Trim()} ({input.Email.Trim()}) as {input.Role}{(allowance.On ? $", daily allowance {allowance.DailyAllowance:0.##}" : "")}",
                new { input.Role, approver_ids = chain, input.EmployeeCode, input.Department, daily_allowance = allowance.DailyAllowance, da_sundays = allowance.DaSundays, da_from = allowance.DaFrom });
            await tx.CommitAsync();
            // Their first days go on the sheet now rather than at the clock's next round.
            if (allowance.On) await Allowances.Fill(conn, id);
            var row = await conn.QuerySingleAsync<AuthEndpoints.UserRow>(AuthEndpoints.UserSql + " WHERE u.id = @id", new { id });
            return Results.Created($"/api/v1/users/{id}", AuthEndpoints.Profile(row));
        });

        people.MapPut("/users/{id:guid}", async (Guid id, UserInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            ValidateUser(input, creating: false);
            me.RequireMayAssign(input.Role);
            await using var conn = await db.Open();
            var existing = await conn.QuerySingleOrDefaultAsync<AuthEndpoints.UserRow>(AuthEndpoints.UserSql + " WHERE u.id = @id AND u.company_id = @companyId", new { id, companyId = me.CompanyId })
                ?? throw ApiException.NotFound("User");
            me.RequireMayManage(existing.Role);
            if (id == me.UserId && (input.Role != me.Role || input.IsActive == false)) throw ApiException.Validation("You cannot demote or deactivate yourself");
            var roleChanged = existing.Role != input.Role || (input.IsActive is { } a && a != existing.IsActive);
            // An older copy of the app sends only the first approver; unless that one changed, the rest of the order stands.
            var named = await Approvals.Named(conn, id);
            List<Guid> chain = input.ApproverIds ?? (input.ManagerId == existing.ManagerId ? named : input.ManagerId is { } m ? [m] : []);
            var chainChanged = !chain.SequenceEqual(named);
            if (chainChanged) await Approvals.Check(conn, me.CompanyId, id, chain);
            // Someone who leaves, or becomes an employee, can no longer be anybody's approver.
            var stopsApproving = existing.IsActive && existing.Role != Roles.Employee && (input.IsActive == false || input.Role == Roles.Employee);
            var before = await Allowances.Of(conn, id);
            var allowance = await AllowanceFor(conn, me.CompanyId, input, before, reactivated: !existing.IsActive && input.IsActive == true);
            var allowanceChanged = allowance.DailyAllowance != before.DailyAllowance || allowance.DaSundays != before.DaSundays || allowance.DaFrom != before.DaFrom;
            // Before the settings change, the days owed under the old ones go on the sheet, so moving the start date forward drops none.
            if (allowanceChanged && existing.IsActive) await Allowances.Fill(conn, id);

            await using var tx = await conn.BeginTransactionAsync();
            await conn.ExecuteAsync("""
                UPDATE app_user SET email = @email, full_name = @name, employee_code = @code, department = @dept, role = @role::user_role,
                                    is_active = coalesce(@isActive, is_active), session_version = session_version + @bump,
                                    daily_allowance = @allowance, da_sundays = @sundays, da_from = @from, updated_at = now()
                WHERE id = @id
                """, new { id, email = input.Email.Trim(), name = input.FullName.Trim(), code = input.EmployeeCode?.Trim(), dept = input.Department?.Trim(), role = input.Role, input.IsActive, bump = roleChanged ? 1 : 0,
                           allowance = allowance.DailyAllowance, sundays = allowance.DaSundays, from = allowance.DaFrom }, tx);
            // Claims still waiting move onto the new order; any that now need nobody else are approved.
            var finished = chainChanged ? await Approvals.Save(conn, tx, id, chain, me.UserId) : 0;
            if (stopsApproving) finished += await Approvals.Unseat(conn, tx, id, me.UserId);
            await Audit.Log(conn, tx, http, me, input.IsActive == false && existing.IsActive ? "user.deactivate" : "user.update", "user", id,
                $"Updated {input.FullName.Trim()}: {input.Role}{(input.IsActive == false ? ", inactive" : "")}{(existing.Role != input.Role ? $" (was {existing.Role})" : "")}{(chainChanged ? ", approvers changed" : "")}{(allowanceChanged ? allowance.On ? $", daily allowance {allowance.DailyAllowance:0.##}{(allowance.DaSundays ? " with Sundays" : "")} from {allowance.DaFrom:d MMM yyyy}" : ", daily allowance off" : "")}{(finished > 0 ? $"; {finished} waiting claim(s) needed nobody else and are approved" : "")}",
                new { input.Role, approver_ids = chain, approvers_changed = chainChanged, input.IsActive, previous_role = existing.Role, claims_approved = finished,
                      daily_allowance = allowance.DailyAllowance, da_sundays = allowance.DaSundays, da_from = allowance.DaFrom });
            await tx.CommitAsync();
            if (allowance.On) await Allowances.Fill(conn, id);
            var row = await conn.QuerySingleAsync<AuthEndpoints.UserRow>(AuthEndpoints.UserSql + " WHERE u.id = @id", new { id });
            return Results.Ok(AuthEndpoints.Profile(row));
        });

        // One person's daily allowance for a month: the settings, and each day that has an entry, for the calendar under People.
        people.MapGet("/users/{id:guid}/allowance", async (Guid id, string? period, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var role = await conn.ExecuteScalarAsync<string?>("SELECT role::text FROM app_user WHERE id = @id AND company_id = @companyId", new { id, companyId = me.CompanyId })
                ?? throw ApiException.NotFound("User");
            var today = await Allowances.Today(conn, me.CompanyId);
            period ??= today.ToString("yyyy-MM");
            if (!System.Text.RegularExpressions.Regex.IsMatch(period, @"^\d{4}-(0[1-9]|1[0-2])$")) throw ApiException.Validation("period must be YYYY-MM");
            var settings = await Allowances.Of(conn, id);
            var days = await Allowances.Month(conn, id, period);
            return Results.Ok(new
            {
                period, today,
                daily_allowance = settings.On ? settings.DailyAllowance : null, da_sundays = settings.DaSundays, da_from = settings.On ? settings.DaFrom : null,
                // Whether the caller may un-approve a day or approve it again.
                can_rule = me.MayAssign(role),
                days = days.Select(d => new { day = d.Date, claim_id = d.ClaimId, status = d.Status, amount = d.Amount }),
                paid_days = days.Count(d => d.Status is "approved" or "cleared"),
                paid_total = days.Where(d => d.Status is "approved" or "cleared").Sum(d => d.Amount),
            });
        });

        people.MapPost("/users/{id:guid}/reset-password", async (Guid id, ResetPasswordRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            if (string.IsNullOrWhiteSpace(req.NewPassword) || req.NewPassword.Length < 8) throw ApiException.Validation("Password must be at least 8 characters");
            await using var conn = await db.Open();
            var targetRole = await conn.ExecuteScalarAsync<string?>("SELECT role::text FROM app_user WHERE id = @id AND company_id = @companyId", new { id, companyId = me.CompanyId })
                ?? throw ApiException.NotFound("User");
            me.RequireMayManage(targetRole);
            var n = await conn.ExecuteAsync("UPDATE app_user SET password_hash = @hash, session_version = session_version + 1, updated_at = now() WHERE id = @id AND company_id = @companyId",
                new { id, companyId = me.CompanyId, hash = Bootstrap.Hash(req.NewPassword) });
            if (n == 0) throw ApiException.NotFound("User");
            // That settles their "I forgot my password" request, and any reset link still out there.
            await conn.ExecuteAsync("UPDATE password_reset SET resolved_at = now() WHERE user_id = @id AND resolved_at IS NULL; UPDATE refresh_token SET revoked_at = now() WHERE user_id = @id AND revoked_at IS NULL", new { id });
            await Audit.Log(conn, null, http, me, "user.reset_password", "user", id, "Reset a person's password");
            return Results.NoContent();
        });

        g.MapGet("/categories", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var rows = await conn.QueryAsync<CatalogueEndpoints.CategoryRow>(CatalogueEndpoints.CategorySql + " ORDER BY sort_order, name", new { companyId = me.CompanyId });
            return Results.Ok(new { items = rows });
        });

        g.MapPost("/categories", async (CategoryInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            ValidateCategory(input);
            await using var conn = await db.Open();
            var id = await conn.ExecuteScalarAsync<Guid>("""
                INSERT INTO category(company_id, code, name, icon, sort_order, is_active) VALUES (@companyId, @code, @name, @icon, @sort, coalesce(@isActive, true))
                ON CONFLICT (company_id, code) DO UPDATE SET name = EXCLUDED.name, icon = EXCLUDED.icon, sort_order = EXCLUDED.sort_order, is_active = EXCLUDED.is_active RETURNING id
                """, new { companyId = me.CompanyId, code = input.Code.Trim().ToLowerInvariant(), name = input.Name.Trim(), icon = input.Icon ?? "receipt", sort = input.SortOrder ?? 100, input.IsActive });
            await Audit.Log(conn, null, http, me, "category.save", "category", id, $"Saved category {input.Name.Trim()}", new { input.Code, input.IsActive });
            return Results.Ok(await conn.QuerySingleAsync<CatalogueEndpoints.CategoryRow>(CatalogueEndpoints.CategorySql + " AND id = @id", new { companyId = me.CompanyId, id }));
        });

        g.MapPut("/categories/{id:guid}", async (Guid id, CategoryInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            ValidateCategory(input);
            await using var conn = await db.Open();
            var n = await conn.ExecuteAsync("UPDATE category SET code = @code, name = @name, icon = @icon, sort_order = @sort, is_active = coalesce(@isActive, is_active) WHERE id = @id AND company_id = @companyId",
                new { id, companyId = me.CompanyId, code = input.Code.Trim().ToLowerInvariant(), name = input.Name.Trim(), icon = input.Icon ?? "receipt", sort = input.SortOrder ?? 100, input.IsActive });
            if (n == 0) throw ApiException.NotFound("Category");
            await Audit.Log(conn, null, http, me, "category.save", "category", id, $"Saved category {input.Name.Trim()}", new { input.Code, input.IsActive });
            return Results.Ok(await conn.QuerySingleAsync<CatalogueEndpoints.CategoryRow>(CatalogueEndpoints.CategorySql + " AND id = @id", new { companyId = me.CompanyId, id }));
        });

        // Replace the whole policy in one call: the app edits it as a table.
        g.MapPut("/policy", async (List<RuleInput> rules, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            if (rules.Count(r => r.CategoryId is null) > 1) throw ApiException.Validation("Only one company-wide rule is allowed");
            if (rules.GroupBy(r => r.CategoryId).Any(g => g.Count() > 1)) throw ApiException.Validation("Duplicate category rule");
            foreach (var r in rules)
                if (r.MaxPerClaim is < 0 || r.MaxPerMonth is < 0 || r.ReceiptRequiredAbove is < 0 || r.MaxDaysToSubmit is < 0)
                    throw ApiException.Validation("Limits cannot be negative");
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            await conn.ExecuteAsync("DELETE FROM policy_rule WHERE company_id = @companyId", new { companyId = me.CompanyId }, tx);
            foreach (var r in rules)
                await conn.ExecuteAsync("""
                    INSERT INTO policy_rule(company_id, category_id, max_per_claim, max_per_month, receipt_required_above, max_days_to_submit, notes)
                    VALUES (@companyId, @categoryId, @maxPerClaim, @maxPerMonth, coalesce(@receiptAbove, 0), @maxDays, @notes)
                    """, new { companyId = me.CompanyId, r.CategoryId, r.MaxPerClaim, r.MaxPerMonth, receiptAbove = r.ReceiptRequiredAbove, maxDays = r.MaxDaysToSubmit, notes = r.Notes?.Trim() }, tx);
            await Audit.Log(conn, tx, http, me, "policy.update", "policy", me.CompanyId, $"Saved the spending policy ({rules.Count} rule(s))", new { rules });
            await tx.CommitAsync();
            var rows = await conn.QueryAsync<CatalogueEndpoints.PolicyRuleRow>(CatalogueEndpoints.PolicySql, new { companyId = me.CompanyId });
            return Results.Ok(new { items = rows });
        });
    }

    private static void ValidateUser(UserInput input, bool creating)
    {
        if (string.IsNullOrWhiteSpace(input.Email) || !input.Email.Contains('@')) throw ApiException.Validation("A valid email is required");
        if (string.IsNullOrWhiteSpace(input.FullName)) throw ApiException.Validation("Full name is required");
        if (!Roles.All.Contains(input.Role)) throw ApiException.Validation("Role must be super_admin, admin, approver or employee");
        if (creating && (string.IsNullOrWhiteSpace(input.Password) || input.Password.Length < 8)) throw ApiException.Validation("Password must be at least 8 characters");
    }

    /// <summary>
    /// The allowance settings a save leaves a person with. An amount left out
    /// keeps what they have. When the amount or the Sunday rule changes, or the
    /// person comes back from being inactive, the settings apply from today
    /// unless the save names another start date: so a change never reaches back
    /// over days already gone by unless someone asks for that.
    /// </summary>
    private static async Task<Allowances.Settings> AllowanceFor(Npgsql.NpgsqlConnection conn, Guid companyId, UserInput input, Allowances.Settings before, bool reactivated)
    {
        if (input.DailyAllowance is < 0) throw ApiException.Validation("The daily allowance cannot be negative");
        if (input.DailyAllowance > Allowances.Most) throw ApiException.Validation($"The daily allowance cannot be more than {Allowances.Most:N0}");
        var amount = input.DailyAllowance ?? before.DailyAllowance ?? 0;
        var sundays = input.DaSundays ?? before.DaSundays;
        if (amount <= 0) return new Allowances.Settings { DailyAllowance = null, DaSundays = sundays, DaFrom = null };

        var today = await Allowances.Today(conn, companyId);
        var restarted = !before.On || amount != before.DailyAllowance || sundays != before.DaSundays || reactivated;
        var named = input.DaFrom is { } d && d != before.DaFrom ? d : (DateOnly?)null;
        var from = named ?? (restarted ? today : before.DaFrom ?? today);
        if (from != before.DaFrom && from < today.AddDays(-Allowances.MostDaysBack))
            throw ApiException.Validation($"The daily allowance can start at most {Allowances.MostDaysBack} days back");
        return new Allowances.Settings { DailyAllowance = amount, DaSundays = sundays, DaFrom = from };
    }

    private static void ValidateCategory(CategoryInput input)
    {
        if (string.IsNullOrWhiteSpace(input.Code) || string.IsNullOrWhiteSpace(input.Name)) throw ApiException.Validation("Code and name are required");
    }
}

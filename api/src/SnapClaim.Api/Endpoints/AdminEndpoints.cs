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
    /// DailyAllowance is the amount for a day at HQ or in the home region, and
    /// DailyAllowanceOffsite the amount for a day offsite: 0 turns either off,
    /// and leaving one out leaves it as it is (older copies of the app do not
    /// send them). DaSundays says whether Sundays are paid; DaFrom is the first
    /// day the settings apply to, today if not given.
    /// </para>
    /// <para>
    /// AutoApprove marks a person whose claims need no approval; only a super
    /// admin may change it, and leaving it out leaves it as it is.
    /// </para>
    /// <para>
    /// GradeId places the person in a grade, which may carry spending limits of
    /// its own: leaving it out leaves it as it is, and the empty id takes them
    /// out of any grade.
    /// </para>
    public sealed record UserInput(string Email, string FullName, string Role, Guid? ManagerId, string? EmployeeCode, string? Department, string? Password, bool? IsActive, List<Guid>? ApproverIds,
        decimal? DailyAllowance, bool? DaSundays, DateOnly? DaFrom, decimal? DailyAllowanceOffsite, bool? AutoApprove, Guid? GradeId = null);
    public sealed record ResetPasswordRequest(string NewPassword);
    public sealed record CategoryInput(string Code, string Name, string? Icon, int? SortOrder, bool? IsActive);
    public sealed record RuleInput(Guid? CategoryId, decimal? MaxPerClaim, decimal? MaxPerMonth, decimal? ReceiptRequiredAbove, int? MaxDaysToSubmit, string? Notes);
    public sealed record GradeInput(string? Name, int? SortOrder);

    public sealed class GradeRow
    {
        public Guid Id { get; set; }
        public string Name { get; set; } = "";
        public int SortOrder { get; set; }
        /// <summary>How many active people are placed in it.</summary>
        public int People { get; set; }
    }

    private const string GradeSql = """
        SELECT g.id, g.name, g.sort_order, (SELECT count(*) FROM app_user u WHERE u.grade_id = g.id AND u.is_active)::int AS people
        FROM grade g WHERE g.company_id = @companyId
        """;

    public static void Map(RouteGroupBuilder api)
    {
        // Names only, for anyone: the colleagues a person can say were at a team meal.
        api.MapGet("/colleagues", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var rows = await conn.QueryAsync<(Guid id, string full_name, string? department)>(
                "SELECT id, full_name, department FROM app_user WHERE company_id = @companyId AND is_active AND id <> @userId ORDER BY full_name", new { companyId = me.CompanyId, userId = me.UserId });
            return Results.Ok(new { items = rows.Select(r => new { id = r.id, full_name = r.full_name, department = r.department }) });
        }).RequireAuthorization(Policies.User);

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
            if (input.AutoApprove == true) me.RequireSuperAdmin();
            var grade = await GradeFor(conn, me.CompanyId, input.GradeId, (null, null));
            if (await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM app_user WHERE email = @email)", new { email = input.Email.Trim() }))
                throw ApiException.Conflict("email_taken", "A user with this email already exists");
            await using var tx = await conn.BeginTransactionAsync();
            var id = await conn.ExecuteScalarAsync<Guid>("""
                INSERT INTO app_user(company_id, email, full_name, employee_code, department, password_hash, role, daily_allowance, daily_allowance_offsite, da_sundays, da_from, auto_approve, grade_id)
                VALUES (@companyId, @email, @name, @code, @dept, @hash, @role::user_role, @allowance, @offsite, @sundays, @from, @auto, @grade) RETURNING id
                """, new { companyId = me.CompanyId, email = input.Email.Trim(), name = input.FullName.Trim(), code = input.EmployeeCode?.Trim(), dept = input.Department?.Trim(), hash = Bootstrap.Hash(input.Password!), role = input.Role,
                           allowance = allowance.DailyAllowance, offsite = allowance.DailyAllowanceOffsite, sundays = allowance.DaSundays, from = allowance.DaFrom, auto = input.AutoApprove == true, grade = grade.Id }, tx);
            await Approvals.Save(conn, tx, id, chain, me.UserId);
            await Audit.Log(conn, tx, http, me, "user.create", "user", id, $"Added {input.FullName.Trim()} ({input.Email.Trim()}) as {input.Role}{(allowance.On ? $", daily allowance {allowance.DailyAllowance:0.##}" : "")}",
                new { input.Role, approver_ids = chain, input.EmployeeCode, input.Department, daily_allowance = allowance.DailyAllowance, daily_allowance_offsite = allowance.DailyAllowanceOffsite, da_sundays = allowance.DaSundays, da_from = allowance.DaFrom });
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
            // Whether their claims need no approval: a super admin's call, and nobody else's.
            var auto = input.AutoApprove ?? existing.AutoApprove;
            if (auto != existing.AutoApprove) me.RequireSuperAdmin();
            var grade = await GradeFor(conn, me.CompanyId, input.GradeId, (existing.GradeId, existing.GradeName));
            var allowanceChanged = allowance.DailyAllowance != before.DailyAllowance || allowance.DailyAllowanceOffsite != before.DailyAllowanceOffsite || allowance.DaSundays != before.DaSundays || allowance.DaFrom != before.DaFrom;
            // What this save changes about the person, field by field, for the audit trail.
            var people = (await conn.QueryAsync<(Guid id, string name)>("SELECT id, full_name FROM app_user WHERE id = ANY(@ids)", new { ids = named.Concat(chain).Distinct().ToArray() })).ToDictionary(p => p.id, p => p.name);
            string? Order(IEnumerable<Guid> ids) => string.Join(", then ", ids.Select(i => people.TryGetValue(i, out var n) ? n : "someone")) is { Length: > 0 } s ? s : null;
            static string? Amount(decimal? a) => a is > 0 ? a.Value.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture) : null;
            static string YesNo(bool b) => b ? "yes" : "no";
            static string? Day(DateOnly? d) => d?.ToString("d MMM yyyy", System.Globalization.CultureInfo.InvariantCulture);
            var changes = new List<ClaimEndpoints.Change>();
            void Changed(string field, string label, string? was, string? now)
            {
                was = string.IsNullOrWhiteSpace(was) ? null : was.Trim();
                now = string.IsNullOrWhiteSpace(now) ? null : now.Trim();
                if (!string.Equals(was, now, field == "email" ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)) changes.Add(new(field, label, was, now));
            }
            Changed("full_name", "Name", existing.FullName, input.FullName);
            Changed("email", "Email", existing.Email, input.Email);
            Changed("employee_code", "Employee code", existing.EmployeeCode, input.EmployeeCode);
            Changed("department", "Department", existing.Department, input.Department);
            Changed("role", "Role", existing.Role, input.Role);
            Changed("is_active", "Active", YesNo(existing.IsActive), YesNo(input.IsActive ?? existing.IsActive));
            Changed("approvers", "Approvers", Order(named), Order(chain));
            Changed("auto_approve", "Claims need no approval", YesNo(existing.AutoApprove), YesNo(auto));
            Changed("grade", "Grade", existing.GradeName, grade.Name);
            Changed("daily_allowance", "Daily allowance at home", Amount(before.DailyAllowance), Amount(allowance.DailyAllowance));
            Changed("daily_allowance_offsite", "Daily allowance offsite", Amount(before.DailyAllowanceOffsite), Amount(allowance.DailyAllowanceOffsite));
            if (before.Any || allowance.Any)
            {
                Changed("da_sundays", "Paid on Sundays", YesNo(before.DaSundays), YesNo(allowance.DaSundays));
                Changed("da_from", "Allowance starts", Day(before.Any ? before.DaFrom : null), Day(allowance.DaFrom));
            }
            // Before the settings change, the days owed under the old ones go on the sheet, so moving the start date forward drops none.
            if (allowanceChanged && existing.IsActive) await Allowances.Fill(conn, id);

            await using var tx = await conn.BeginTransactionAsync();
            await conn.ExecuteAsync("""
                UPDATE app_user SET email = @email, full_name = @name, employee_code = @code, department = @dept, role = @role::user_role,
                                    is_active = coalesce(@isActive, is_active), session_version = session_version + @bump,
                                    daily_allowance = @allowance, daily_allowance_offsite = @offsite, da_sundays = @sundays, da_from = @from, auto_approve = @auto, grade_id = @grade, updated_at = now()
                WHERE id = @id
                """, new { id, email = input.Email.Trim(), name = input.FullName.Trim(), code = input.EmployeeCode?.Trim(), dept = input.Department?.Trim(), role = input.Role, input.IsActive, bump = roleChanged ? 1 : 0,
                           allowance = allowance.DailyAllowance, offsite = allowance.DailyAllowanceOffsite, sundays = allowance.DaSundays, from = allowance.DaFrom, auto, grade = grade.Id }, tx);
            // Claims still waiting move onto the new order; any that now need nobody else are approved.
            var finished = chainChanged ? await Approvals.Save(conn, tx, id, chain, me.UserId) : 0;
            if (stopsApproving) finished += await Approvals.Unseat(conn, tx, id, me.UserId);
            // Switched on: what of theirs is waiting is approved along with the change.
            var settled = auto && !existing.AutoApprove ? await Approvals.ApproveAutomatically(conn, tx, employeeId: id) : 0;
            await Audit.Log(conn, tx, http, me, input.IsActive == false && existing.IsActive ? "user.deactivate" : "user.update", "user", id,
                $"Updated {input.FullName.Trim()}: {input.Role}{(input.IsActive == false ? ", inactive" : "")}{(existing.Role != input.Role ? $" (was {existing.Role})" : "")}{(chainChanged ? ", approvers changed" : "")}{(allowanceChanged ? allowance.Any ? $", daily allowance {allowance.DailyAllowance ?? 0:0.##} at home and {allowance.DailyAllowanceOffsite ?? 0:0.##} offsite{(allowance.DaSundays ? ", Sundays paid" : "")}, from {allowance.DaFrom:d MMM yyyy}" : ", daily allowance off" : "")}{(auto != existing.AutoApprove ? auto ? ", claims now need no approval" : ", claims now need approval again" : "")}{(finished > 0 ? $"; {finished} waiting claim(s) needed nobody else and are approved" : "")}{(settled > 0 ? $"; {settled} waiting claim(s) approved automatically" : "")}",
                new { input.Role, approver_ids = chain, approvers_changed = chainChanged, input.IsActive, previous_role = existing.Role, claims_approved = finished + settled, auto_approve = auto, changes,
                      daily_allowance = allowance.DailyAllowance, daily_allowance_offsite = allowance.DailyAllowanceOffsite, da_sundays = allowance.DaSundays, da_from = allowance.DaFrom });
            await tx.CommitAsync();
            if (allowance.On) await Allowances.Fill(conn, id);
            var row = await conn.QuerySingleAsync<AuthEndpoints.UserRow>(AuthEndpoints.UserSql + " WHERE u.id = @id", new { id });
            return Results.Ok(AuthEndpoints.Profile(row));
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

        // Grades: the levels people are placed in, each of which may carry spending limits of its own. Administrators
        // read them, to place the people they look after; naming them, like the limits, is the super admin's.
        people.MapGet("/grades", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            return Results.Ok(new { items = await conn.QueryAsync<GradeRow>(GradeSql + " ORDER BY g.sort_order, g.name", new { companyId = me.CompanyId }) });
        });

        g.MapPost("/grades", async (GradeInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var name = GradeName(input);
            await using var conn = await db.Open();
            if (await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM grade WHERE company_id = @companyId AND lower(name) = lower(@name))", new { companyId = me.CompanyId, name }))
                throw ApiException.Conflict("grade_taken", "There is already a grade with this name");
            var id = await conn.ExecuteScalarAsync<Guid>(
                "INSERT INTO grade(company_id, name, sort_order) VALUES (@companyId, @name, coalesce(@sort, (SELECT coalesce(max(sort_order), 0) + 10 FROM grade WHERE company_id = @companyId))) RETURNING id",
                new { companyId = me.CompanyId, name, sort = input.SortOrder });
            await Audit.Log(conn, null, http, me, "grade.create", "grade", id, $"Added the grade {name}", new { name });
            return Results.Ok(await conn.QuerySingleAsync<GradeRow>(GradeSql + " AND g.id = @id", new { companyId = me.CompanyId, id }));
        });

        g.MapPut("/grades/{id:guid}", async (Guid id, GradeInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var name = GradeName(input);
            await using var conn = await db.Open();
            var was = await conn.ExecuteScalarAsync<string?>("SELECT name FROM grade WHERE id = @id AND company_id = @companyId", new { id, companyId = me.CompanyId }) ?? throw ApiException.NotFound("Grade");
            if (await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM grade WHERE company_id = @companyId AND lower(name) = lower(@name) AND id <> @id)", new { companyId = me.CompanyId, name, id }))
                throw ApiException.Conflict("grade_taken", "There is already a grade with this name");
            await conn.ExecuteAsync("UPDATE grade SET name = @name, sort_order = coalesce(@sort, sort_order) WHERE id = @id", new { id, name, sort = input.SortOrder });
            await Audit.Log(conn, null, http, me, "grade.update", "grade", id, was == name ? $"Saved the grade {name}" : $"Renamed the grade {was} to {name}", new { name, was });
            return Results.Ok(await conn.QuerySingleAsync<GradeRow>(GradeSql + " AND g.id = @id", new { companyId = me.CompanyId, id }));
        });

        // Removing a grade takes its limits with it; the people in it stay, in no grade.
        g.MapDelete("/grades/{id:guid}", async (Guid id, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var row = await conn.QuerySingleOrDefaultAsync<GradeRow>(GradeSql + " AND g.id = @id", new { companyId = me.CompanyId, id }) ?? throw ApiException.NotFound("Grade");
            await using var tx = await conn.BeginTransactionAsync();
            var rules = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM policy_rule WHERE grade_id = @id", new { id }, tx);
            await conn.ExecuteAsync("DELETE FROM grade WHERE id = @id", new { id }, tx);
            await Audit.Log(conn, tx, http, me, "grade.delete", "grade", id, $"Removed the grade {row.Name}{(row.People > 0 ? $", which {row.People} {(row.People == 1 ? "person was" : "people were")} in" : "")}{(rules > 0 ? $", and its {rules} limit rule(s)" : "")}", new { name = row.Name, people = row.People, rules });
            await tx.CommitAsync();
            return Results.NoContent();
        });

        // Every rule, for the policy screen: for everyone, by grade and by person; with the grades to choose from.
        g.MapGet("/policy", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            return Results.Ok(await WholePolicy(conn, me.CompanyId));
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

        // Replaces the rules of one scope in one call; the app edits each as a table. With neither a grade nor a person
        // named, the scope is everyone: the company-wide rule and the per-category ones. With one of them, it is that
        // grade's or that person's limits, which are only the two caps; rows that set neither are not kept.
        g.MapPut("/policy", async (List<RuleInput> rules, HttpContext http, Db db, Guid? gradeId, Guid? userId) =>
        {
            var me = Current.From(http.User);
            if (gradeId is not null && userId is not null) throw ApiException.Validation("Limits are for a grade or for a person, not both");
            if (rules.Count(r => r.CategoryId is null) > 1) throw ApiException.Validation("Only one rule for every category is allowed");
            if (rules.GroupBy(r => r.CategoryId).Any(g => g.Count() > 1)) throw ApiException.Validation("Duplicate category rule");
            foreach (var r in rules)
                if (r.MaxPerClaim is < 0 || r.MaxPerMonth is < 0 || r.ReceiptRequiredAbove is < 0 || r.MaxDaysToSubmit is < 0)
                    throw ApiException.Validation("Limits cannot be negative");
            await using var conn = await db.Open();
            var scoped = gradeId is not null || userId is not null;
            var whose = gradeId is not null
                ? "grade " + (await conn.ExecuteScalarAsync<string?>("SELECT name FROM grade WHERE id = @gradeId AND company_id = @companyId", new { gradeId, companyId = me.CompanyId }) ?? throw ApiException.NotFound("Grade"))
                : userId is not null
                    ? await conn.ExecuteScalarAsync<string?>("SELECT full_name FROM app_user WHERE id = @userId AND company_id = @companyId", new { userId, companyId = me.CompanyId }) ?? throw ApiException.NotFound("User")
                    : null;
            if (scoped) rules = rules.Where(r => r.MaxPerClaim is not null || r.MaxPerMonth is not null).ToList();
            await using var tx = await conn.BeginTransactionAsync();
            await conn.ExecuteAsync("DELETE FROM policy_rule WHERE company_id = @companyId AND grade_id IS NOT DISTINCT FROM @gradeId AND user_id IS NOT DISTINCT FROM @userId", new { companyId = me.CompanyId, gradeId, userId }, tx);
            foreach (var r in rules)
                await conn.ExecuteAsync("""
                    INSERT INTO policy_rule(company_id, grade_id, user_id, category_id, max_per_claim, max_per_month, receipt_required_above, max_days_to_submit, notes)
                    VALUES (@companyId, @gradeId, @userId, @categoryId, @maxPerClaim, @maxPerMonth, coalesce(@receiptAbove, 0), @maxDays, @notes)
                    """, new { companyId = me.CompanyId, gradeId, userId, r.CategoryId, r.MaxPerClaim, r.MaxPerMonth, receiptAbove = scoped ? null : r.ReceiptRequiredAbove, maxDays = scoped ? null : r.MaxDaysToSubmit, notes = scoped ? null : r.Notes?.Trim() }, tx);
            await Audit.Log(conn, tx, http, me, "policy.update", "policy", me.CompanyId,
                whose is null ? $"Saved the spending policy ({rules.Count} rule(s))" : rules.Count == 0 ? $"Removed the spending limits of {whose}" : $"Saved the spending limits of {whose} ({rules.Count} rule(s))",
                new { rules, grade_id = gradeId, user_id = userId });
            await tx.CommitAsync();
            return Results.Ok(await WholePolicy(conn, me.CompanyId));
        });
    }

    /// <summary>The policy as the super admin's screen reads it. items is the rules for everyone, which is all that older copies of the app know of.</summary>
    private static async Task<object> WholePolicy(Npgsql.NpgsqlConnection conn, Guid companyId)
    {
        var rules = (await conn.QueryAsync<CatalogueEndpoints.PolicyRuleRow>(CatalogueEndpoints.AllPolicySql, new { companyId })).ToList();
        var grades = await conn.QueryAsync<GradeRow>(GradeSql + " ORDER BY g.sort_order, g.name", new { companyId });
        return new { items = rules.Where(r => r.GradeId is null && r.UserId is null), rules, grades };
    }

    private static string GradeName(GradeInput input)
    {
        var name = input.Name?.Trim();
        if (string.IsNullOrEmpty(name)) throw ApiException.Validation("Give the grade a name");
        if (name.Length > 60) throw ApiException.Validation("Keep the grade's name under 60 characters");
        return name;
    }

    /// <summary>The grade a save leaves a person in: left out keeps what they have, the empty id takes them out of any, and anything else has to be one of the company's grades.</summary>
    private static async Task<(Guid? Id, string? Name)> GradeFor(Npgsql.NpgsqlConnection conn, Guid companyId, Guid? asked, (Guid? Id, string? Name) before)
    {
        if (asked is null) return before;
        if (asked == Guid.Empty) return (null, null);
        var name = await conn.ExecuteScalarAsync<string?>("SELECT name FROM grade WHERE id = @id AND company_id = @companyId", new { id = asked, companyId })
            ?? throw ApiException.Validation("Grade not found");
        return (asked, name);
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
        if (input.DailyAllowance is < 0 || input.DailyAllowanceOffsite is < 0) throw ApiException.Validation("The daily allowance cannot be negative");
        if (input.DailyAllowance > Allowances.Most || input.DailyAllowanceOffsite > Allowances.Most) throw ApiException.Validation($"The daily allowance cannot be more than {Allowances.Most:N0}");
        var amount = input.DailyAllowance ?? before.DailyAllowance ?? 0;
        var offsite = input.DailyAllowanceOffsite ?? before.DailyAllowanceOffsite ?? 0;
        var sundays = input.DaSundays ?? before.DaSundays;
        if (amount <= 0 && offsite <= 0) return new Allowances.Settings { DailyAllowance = null, DailyAllowanceOffsite = null, DaSundays = sundays, DaFrom = null };

        var today = await Allowances.Today(conn, companyId);
        // The start date is about the days the clock adds, so only the home amount and the Sunday rule move it; a new offsite amount just applies to days marked from now on.
        var restarted = !before.Any || reactivated || (amount > 0 && (amount != (before.DailyAllowance ?? 0) || sundays != before.DaSundays));
        var named = input.DaFrom is { } d && d != before.DaFrom ? d : (DateOnly?)null;
        var from = named ?? (restarted ? today : before.DaFrom ?? today);
        if (from != before.DaFrom && from < today.AddDays(-Allowances.MostDaysBack))
            throw ApiException.Validation($"The daily allowance can start at most {Allowances.MostDaysBack} days back");
        return new Allowances.Settings { DailyAllowance = amount > 0 ? amount : null, DailyAllowanceOffsite = offsite > 0 ? offsite : null, DaSundays = sundays, DaFrom = from };
    }

    private static void ValidateCategory(CategoryInput input)
    {
        if (string.IsNullOrWhiteSpace(input.Code) || string.IsNullOrWhiteSpace(input.Name)) throw ApiException.Validation("Code and name are required");
    }
}

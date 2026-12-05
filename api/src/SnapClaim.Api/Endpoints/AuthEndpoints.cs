using System.Text.Json;
using Dapper;
using Microsoft.Extensions.Caching.Memory;
using Npgsql;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

public static class AuthEndpoints
{
    public sealed record LoginRequest(string Email, string Password);
    public sealed record RefreshRequest(string RefreshToken);
    public sealed record ChangePasswordRequest(string CurrentPassword, string NewPassword);
    public sealed record ForgotPasswordRequest(string Email);
    public sealed record ResetCheckRequest(string Token);
    public sealed record ResetPasswordRequest(string Token, string NewPassword);

    public sealed class UserRow
    {
        public Guid Id { get; set; }
        public Guid CompanyId { get; set; }
        public string Email { get; set; } = "";
        public string FullName { get; set; } = "";
        public string? EmployeeCode { get; set; }
        public string? Department { get; set; }
        public string Role { get; set; } = "";
        public Guid? ManagerId { get; set; }
        public string? ManagerName { get; set; }
        /// <summary>Who approves this person's claims, in order, as a JSON array of {id, full_name}. The first is also the manager.</summary>
        public string Approvers { get; set; } = "[]";
        /// <summary>The daily allowance, if this person has one: the amount per day, whether Sundays are paid, and the first day it applies to.</summary>
        /// <summary>Their claims are approved the moment they are submitted, with no approver.</summary>
        public bool AutoApprove { get; set; }
        /// <summary>The grade this person is placed in, which may carry spending limits of its own.</summary>
        public Guid? GradeId { get; set; }
        public string? GradeName { get; set; }
        public decimal? DailyAllowance { get; set; }
        public decimal? DailyAllowanceOffsite { get; set; }
        public bool DaSundays { get; set; }
        public DateOnly? DaFrom { get; set; }
        public bool IsActive { get; set; }
        public int SessionVersion { get; set; }
        public string PasswordHash { get; set; } = "";
        /// <summary>When this person last asked an administrator for a new password, while that request is open. Only read for the People list.</summary>
        public DateTime? ResetRequestedAt { get; set; }
        public string CompanyName { get; set; } = "";
        public string Currency { get; set; } = "INR";
        public string Timezone { get; set; } = "Asia/Kolkata";
    }

    public const string UserSql = """
        SELECT u.id, u.company_id, u.email::text AS email, u.full_name, u.employee_code, u.department, u.role::text AS role,
               u.manager_id, m.full_name AS manager_name, u.is_active, u.session_version, u.password_hash,
               u.daily_allowance, u.daily_allowance_offsite, u.da_sundays, u.da_from, u.auto_approve, u.grade_id, gr.name AS grade_name,
               (SELECT coalesce(json_agg(json_build_object('id', s.approver_id, 'full_name', a.full_name) ORDER BY s.level), '[]'::json)::text
                  FROM approver_step s JOIN app_user a ON a.id = s.approver_id WHERE s.employee_id = u.id) AS approvers,
               c.name AS company_name, c.currency, c.timezone
        FROM app_user u
        JOIN company c ON c.id = u.company_id
        LEFT JOIN app_user m ON m.id = u.manager_id
        LEFT JOIN grade gr ON gr.id = u.grade_id
        """;

    /// <summary>The People list for administrators: each person with their open "please reset my password" request, if any.</summary>
    public static readonly string UserWithResetSql = WithReset(UserSql);

    private static string WithReset(string sql)
    {
        const string anchor = "c.name AS company_name, c.currency, c.timezone";
        if (!sql.Contains(anchor)) throw new InvalidOperationException("UserSql changed shape; update WithReset");
        return sql.Replace(anchor, anchor + """
            ,
                   (SELECT max(pr.requested_at) FROM password_reset pr
                     WHERE pr.user_id = u.id AND pr.token_hash IS NULL AND pr.resolved_at IS NULL AND pr.expires_at > now()) AS reset_requested_at
            """);
    }

    private sealed class Counter { public int Value; }

    /// <summary>At most `limit` passes per key in any 15 minutes, counted in memory (one API instance).</summary>
    private static bool Allow(IMemoryCache cache, string key, int limit)
    {
        var counter = cache.GetOrCreate(key, e =>
        {
            e.AbsoluteExpirationRelativeToNow = TimeSpan.FromMinutes(15);
            return new Counter();
        })!;
        return Interlocked.Increment(ref counter.Value) <= limit;
    }

    public static void Map(RouteGroupBuilder api)
    {
        var g = api.MapGroup("/auth");

        g.MapPost("/login", async (LoginRequest req, HttpContext http, Db db, JwtIssuer jwt, SnapClaimOptions opt) =>
        {
            if (string.IsNullOrWhiteSpace(req.Email) || string.IsNullOrWhiteSpace(req.Password))
                throw ApiException.Validation("Email and password are required");
            await using var conn = await db.Open();
            var user = await conn.QuerySingleOrDefaultAsync<UserRow>(UserSql + " WHERE u.email = @email", new { email = req.Email.Trim() });
            if (user is null || !user.IsActive || !Bootstrap.Verify(user.PasswordHash, req.Password))
            {
                if (user is not null) await Audit.Log(conn, null, http, user.CompanyId, null, user.FullName, "auth.login_failed", "session", user.Id, $"Failed sign-in for {user.Email}");
                await Task.Delay(Random.Shared.Next(150, 400));
                throw new ApiException(401, "invalid_credentials", "Email or password is incorrect");
            }
            // Signing in settles any open "I forgot my password" request: they remembered it.
            await conn.ExecuteAsync("UPDATE app_user SET last_login_at = now() WHERE id = @Id; UPDATE password_reset SET resolved_at = now() WHERE user_id = @Id AND resolved_at IS NULL", new { user.Id });
            await Audit.Log(conn, null, http, user.CompanyId, user.Id, user.FullName, "auth.login", "session", user.Id, $"{user.FullName} signed in");
            return Results.Ok(await Session(conn, user, jwt, opt));
        }).AllowAnonymous();

        g.MapPost("/refresh", async (RefreshRequest req, Db db, JwtIssuer jwt, SnapClaimOptions opt) =>
        {
            if (string.IsNullOrWhiteSpace(req.RefreshToken)) throw ApiException.Validation("refresh_token required");
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var hash = JwtIssuer.Sha256(req.RefreshToken);
            var row = await conn.QuerySingleOrDefaultAsync<(Guid id, Guid user_id, DateTime expires_at, DateTime? revoked_at)>(
                "SELECT id, user_id, expires_at, revoked_at FROM refresh_token WHERE token_hash = @hash FOR UPDATE", new { hash }, tx);
            if (row.id == Guid.Empty || row.revoked_at is not null || row.expires_at < DateTime.UtcNow)
                throw new ApiException(401, "invalid_refresh", "Refresh token is invalid or expired");
            var user = await conn.QuerySingleOrDefaultAsync<UserRow>(UserSql + " WHERE u.id = @id", new { id = row.user_id }, tx);
            if (user is null || !user.IsActive) throw new ApiException(401, "invalid_refresh", "User is inactive");
            await conn.ExecuteAsync("UPDATE refresh_token SET revoked_at = now() WHERE id = @id", new { row.id }, tx);
            var session = await Session(conn, user, jwt, opt, tx);
            await tx.CommitAsync();
            return Results.Ok(session);
        }).AllowAnonymous();

        g.MapPost("/logout", async (RefreshRequest req, HttpContext http, Db db) =>
        {
            await using var conn = await db.Open();
            var hash = JwtIssuer.Sha256(req.RefreshToken ?? "");
            var revoked = await conn.ExecuteAsync("UPDATE refresh_token SET revoked_at = now() WHERE token_hash = @hash AND revoked_at IS NULL", new { hash });
            if (revoked > 0 && await conn.QuerySingleOrDefaultAsync<UserRow>(UserSql + " WHERE u.id = (SELECT user_id FROM refresh_token WHERE token_hash = @hash)", new { hash }) is { } who)
                await Audit.Log(conn, null, http, who.CompanyId, who.Id, who.FullName, "auth.logout", "session", who.Id, "Signed out");
            return Results.NoContent();
        }).AllowAnonymous();

        g.MapPost("/logout-all", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            await conn.ExecuteAsync("UPDATE refresh_token SET revoked_at = now() WHERE user_id = @id AND revoked_at IS NULL; UPDATE app_user SET session_version = session_version + 1 WHERE id = @id",
                new { id = me.UserId });
            await Audit.Log(conn, null, http, me, "auth.logout_all", "session", me.UserId, "Signed out of every device");
            return Results.NoContent();
        }).RequireAuthorization(Policies.User);

        g.MapGet("/me", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var user = await conn.QuerySingleAsync<UserRow>(UserSql + " WHERE u.id = @id", new { id = me.UserId });
            return Results.Ok(new { user = Profile(user), company = Company(user) });
        }).RequireAuthorization(Policies.User);

        g.MapPost("/change-password", async (ChangePasswordRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            if (string.IsNullOrWhiteSpace(req.NewPassword) || req.NewPassword.Length < 8)
                throw ApiException.Validation("New password must be at least 8 characters");
            await using var conn = await db.Open();
            var hash = await conn.ExecuteScalarAsync<string>("SELECT password_hash FROM app_user WHERE id = @id", new { id = me.UserId });
            if (hash is null || !Bootstrap.Verify(hash, req.CurrentPassword)) throw new ApiException(400, "wrong_password", "Current password is incorrect");
            await conn.ExecuteAsync("UPDATE app_user SET password_hash = @hash, updated_at = now() WHERE id = @id", new { hash = Bootstrap.Hash(req.NewPassword), id = me.UserId });
            await Audit.Log(conn, null, http, me, "auth.change_password", "session", me.UserId, "Changed their password");
            return Results.NoContent();
        }).RequireAuthorization(Policies.User);

        MapPasswordReset(g);
    }

    /// <summary>
    /// Forgot password, in three anonymous steps. The answer to the first is the
    /// same whether or not the address has an account, so it cannot be used to
    /// find out who does.
    /// </summary>
    private static void MapPasswordReset(RouteGroupBuilder g)
    {
        g.MapPost("/forgot-password", async (ForgotPasswordRequest req, HttpContext http, Db db, Mailer mailer, IMemoryCache cache) =>
        {
            var email = (req.Email ?? "").Trim();
            if (email.Length == 0 || !email.Contains('@')) throw ApiException.Validation("Enter your work email");
            var ip = Audit.ClientIp(http);
            if (!Allow(cache, "forgot:ip:" + (ip ?? "?"), 30))
                throw new ApiException(429, "too_many_requests", "Too many attempts from here. Try again in a few minutes.");
            // Beyond a handful for one address the request is quietly dropped: no second flood of mail, same answer.
            var act = Allow(cache, "forgot:email:" + email.ToLowerInvariant(), 5);
            var delivery = mailer.Enabled ? "email" : "admin";

            await using var conn = await db.Open();
            var user = await conn.QuerySingleOrDefaultAsync<UserRow>(UserSql + " WHERE u.email = @email", new { email });
            if (user is not null && user.IsActive && act)
            {
                if (delivery == "email")
                {
                    // A new link replaces any earlier one.
                    var token = JwtIssuer.NewRefreshToken();
                    await conn.ExecuteAsync("""
                        UPDATE password_reset SET resolved_at = now() WHERE user_id = @id AND resolved_at IS NULL;
                        INSERT INTO password_reset(user_id, token_hash, expires_at, ip) VALUES (@id, @hash, now() + interval '30 minutes', @ip)
                        """, new { id = user.Id, hash = JwtIssuer.Sha256(token), ip });
                    mailer.SendResetLinkInBackground(user.Email, user.FullName, token, user.CompanyName);
                    await Audit.Log(conn, null, http, user.CompanyId, null, user.FullName, "auth.forgot_password", "user", user.Id, $"{user.FullName} asked for a password reset link");
                }
                else
                {
                    // One open request per person is enough to raise the flag.
                    var added = await conn.ExecuteAsync("""
                        INSERT INTO password_reset(user_id, token_hash, expires_at, ip)
                        SELECT @id, NULL, now() + interval '7 days', @ip
                        WHERE NOT EXISTS (SELECT 1 FROM password_reset WHERE user_id = @id AND token_hash IS NULL AND resolved_at IS NULL AND expires_at > now())
                        """, new { id = user.Id, ip });
                    if (added > 0) await Audit.Log(conn, null, http, user.CompanyId, null, user.FullName, "auth.forgot_password", "user", user.Id, $"{user.FullName} asked an administrator to reset their password");
                }
            }
            await Task.Delay(Random.Shared.Next(150, 400));
            return Results.Ok(new { ok = true, delivery });
        }).AllowAnonymous();

        const string openToken = """
            SELECT pr.id, pr.user_id FROM password_reset pr JOIN app_user u ON u.id = pr.user_id
            WHERE pr.token_hash = @hash AND pr.resolved_at IS NULL AND pr.expires_at > now() AND u.is_active
            """;

        // Lets the reset page say "this link has expired" before anyone types a password.
        g.MapPost("/reset-password/check", async (ResetCheckRequest req, Db db) =>
        {
            if (string.IsNullOrWhiteSpace(req.Token)) return Results.Ok(new { valid = false });
            await using var conn = await db.Open();
            var row = await conn.QuerySingleOrDefaultAsync<(Guid id, Guid user_id)>(openToken, new { hash = JwtIssuer.Sha256(req.Token.Trim()) });
            return Results.Ok(new { valid = row.id != Guid.Empty });
        }).AllowAnonymous();

        g.MapPost("/reset-password", async (ResetPasswordRequest req, HttpContext http, Db db, IMemoryCache cache) =>
        {
            if (string.IsNullOrWhiteSpace(req.NewPassword) || req.NewPassword.Length < 8)
                throw ApiException.Validation("New password must be at least 8 characters");
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var row = string.IsNullOrWhiteSpace(req.Token)
                ? default
                : await conn.QuerySingleOrDefaultAsync<(Guid id, Guid user_id)>(openToken + " FOR UPDATE OF pr", new { hash = JwtIssuer.Sha256(req.Token.Trim()) }, tx);
            if (row.id == Guid.Empty) throw new ApiException(400, "invalid_token", "This reset link is invalid or has expired. Ask for a new one.");
            // New password, every device signed out, every outstanding request settled.
            await conn.ExecuteAsync("""
                UPDATE app_user SET password_hash = @hash, session_version = session_version + 1, updated_at = now() WHERE id = @uid;
                UPDATE refresh_token SET revoked_at = now() WHERE user_id = @uid AND revoked_at IS NULL;
                UPDATE password_reset SET resolved_at = now() WHERE user_id = @uid AND resolved_at IS NULL;
                """, new { uid = row.user_id, hash = Bootstrap.Hash(req.NewPassword) }, tx);
            var user = await conn.QuerySingleAsync<UserRow>(UserSql + " WHERE u.id = @id", new { id = row.user_id }, tx);
            await Audit.Log(conn, tx, http, user.CompanyId, user.Id, user.FullName, "auth.reset_password", "user", user.Id, $"{user.FullName} chose a new password from a reset link");
            await tx.CommitAsync();
            cache.Remove("sv:" + row.user_id);
            return Results.NoContent();
        }).AllowAnonymous();
    }

    private static async Task<object> Session(NpgsqlConnection conn, UserRow user, JwtIssuer jwt, SnapClaimOptions opt, NpgsqlTransaction? tx = null)
    {
        var (access, expires) = jwt.IssueAccess(user.Id, user.CompanyId, user.Role, user.FullName, user.SessionVersion);
        var refresh = JwtIssuer.NewRefreshToken();
        await conn.ExecuteAsync(
            "INSERT INTO refresh_token(user_id, token_hash, expires_at) VALUES (@uid, @hash, @exp)",
            new { uid = user.Id, hash = JwtIssuer.Sha256(refresh), exp = DateTime.UtcNow.AddDays(opt.RefreshTokenDays) }, tx);
        return new { access_token = access, refresh_token = refresh, expires_in = expires, user = Profile(user), company = Company(user) };
    }

    public static object Profile(UserRow u) => new
    {
        id = u.Id, email = u.Email, full_name = u.FullName, employee_code = u.EmployeeCode, department = u.Department,
        role = u.Role, manager_id = u.ManagerId, manager_name = u.ManagerName, is_active = u.IsActive,
        approvers = JsonDocument.Parse(u.Approvers).RootElement.Clone(),
        auto_approve = u.AutoApprove,
        grade_id = u.GradeId, grade_name = u.GradeName,
        // Two amounts: a day at HQ or in the home region, and a day offsite.
        daily_allowance = u.DailyAllowance is > 0 ? u.DailyAllowance : null, daily_allowance_offsite = u.DailyAllowanceOffsite is > 0 ? u.DailyAllowanceOffsite : null,
        da_sundays = u.DaSundays, da_from = u.DailyAllowance is > 0 || u.DailyAllowanceOffsite is > 0 ? u.DaFrom : null,
        reset_requested_at = u.ResetRequestedAt,
        capabilities = Roles.Capabilities(u.Role),
    };

    public static object Company(UserRow u) => new { id = u.CompanyId, name = u.CompanyName, currency = u.Currency, timezone = u.Timezone };
}

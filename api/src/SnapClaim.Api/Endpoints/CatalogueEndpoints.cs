using Dapper;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>Read-only reference data every signed-in user needs: categories and the spending policy.</summary>
public static class CatalogueEndpoints
{
    public sealed class CategoryRow
    {
        public Guid Id { get; set; }
        public string Code { get; set; } = "";
        public string Name { get; set; } = "";
        public string Icon { get; set; } = "";
        public int SortOrder { get; set; }
        public bool IsActive { get; set; }
    }

    public sealed class PolicyRuleRow
    {
        public Guid Id { get; set; }
        public Guid? CategoryId { get; set; }
        public string? CategoryCode { get; set; }
        public string? CategoryName { get; set; }
        /// <summary>Who the rule is for: one grade, one person, or (both empty) everyone.</summary>
        public Guid? GradeId { get; set; }
        public string? GradeName { get; set; }
        public Guid? UserId { get; set; }
        public string? UserName { get; set; }
        public decimal? MaxPerClaim { get; set; }
        public decimal? MaxPerMonth { get; set; }
        public decimal ReceiptRequiredAbove { get; set; }
        public int? MaxDaysToSubmit { get; set; }
        public string? Notes { get; set; }
    }

    public const string CategorySql = "SELECT id, code, name, icon, sort_order, is_active FROM category WHERE company_id = @companyId";
    private const string PolicySelect = """
        SELECT r.id, r.category_id, c.code AS category_code, c.name AS category_name, r.grade_id, g.name AS grade_name, r.user_id, u.full_name AS user_name,
               r.max_per_claim, r.max_per_month, r.receipt_required_above, r.max_days_to_submit, r.notes
        FROM policy_rule r LEFT JOIN category c ON c.id = r.category_id LEFT JOIN grade g ON g.id = r.grade_id LEFT JOIN app_user u ON u.id = r.user_id
        WHERE r.company_id = @companyId
        """;

    /// <summary>The rules for everyone: the company-wide one, then one per category.</summary>
    public const string PolicySql = PolicySelect + " AND r.grade_id IS NULL AND r.user_id IS NULL ORDER BY r.category_id NULLS FIRST, c.sort_order";

    /// <summary>Every rule: for everyone, then by grade, then by person.</summary>
    public const string AllPolicySql = PolicySelect + " ORDER BY (r.user_id IS NOT NULL), (r.grade_id IS NOT NULL), g.sort_order, g.name, u.full_name, r.category_id NULLS FIRST, c.sort_order";

    public static void Map(RouteGroupBuilder api)
    {
        api.MapGet("/categories", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var rows = await conn.QueryAsync<CategoryRow>(CategorySql + " AND is_active ORDER BY sort_order, name", new { companyId = me.CompanyId });
            return Results.Ok(new { items = rows });
        }).RequireAuthorization(Policies.User);

        api.MapGet("/policy", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var rows = (await conn.QueryAsync<PolicyRuleRow>(PolicySql, new { companyId = me.CompanyId })).ToList();
            // What everyone has to follow when filing: receipts, and how soon to submit. The spending limits themselves
            // are for the super admin, who sets them; a claim above one is not something its own filer is told.
            if (!me.IsSuperAdmin)
                foreach (var r in rows) { r.MaxPerClaim = null; r.MaxPerMonth = null; r.Notes = null; }
            return Results.Ok(new { items = rows });
        }).RequireAuthorization(Policies.User);

        // Live compliance check while the form is filled.
        api.MapPost("/policy/check", async (PolicyEngine.CheckRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            // An approver changing someone's submitted claim checks it against that person's limits, not their own.
            var employeeId = me.UserId;
            if (req.ClaimId is { } claimId
                && await conn.ExecuteScalarAsync<Guid?>("SELECT employee_id FROM claim WHERE id = @claimId AND company_id = @companyId", new { claimId, companyId = me.CompanyId }) is { } owner
                && owner != me.UserId)
            {
                await ClaimEndpoints.Load(conn, me, claimId);
                employeeId = owner;
            }
            var flags = await PolicyEngine.Evaluate(conn, me.CompanyId, employeeId, req.ClaimId, req.CategoryId, req.Amount, req.SpentOn, req.HasReceipt, req.Vendor);
            // Someone filing their own claim is not told it is above a limit.
            if (employeeId == me.UserId && !me.IsSuperAdmin) flags = PolicyEngine.Veil(flags);
            return Results.Ok(new { flags });
        }).RequireAuthorization(Policies.User);
    }
}

using System.Text.Json;
using Dapper;
using Npgsql;

namespace SnapClaim.Api.Services;

/// <summary>
/// Auto-verification: checks a claim against the company spending policy and
/// returns flags. "block" flags stop submission; "warn" flags travel with the
/// claim so its approvers see exactly why it needs a closer look.
///
/// Limits are set for everyone, for a grade, or for one person, and within
/// each of those for every category or for one. The limit that applies is the
/// first one set, from the most particular to the most general: the person
/// (this category, then any), their grade (this category, then any), the
/// company (this category, then any).
///
/// A claim above a limit is not something the person who filed it is told:
/// those flags are for its approvers and the administrators (see Veil).
/// </summary>
public static class PolicyEngine
{
    public sealed record Flag(string Code, string Message, string Severity);

    public sealed record CheckRequest(Guid? ClaimId, Guid? CategoryId, decimal Amount, DateOnly SpentOn, bool HasReceipt, string? Vendor);

    /// <summary>The flags that say a claim is above a spending limit.</summary>
    public static readonly string[] LimitCodes = ["over_claim_cap", "over_month_cap"];

    public static bool OverLimit(IEnumerable<Flag> flags) => flags.Any(f => LimitCodes.Contains(f.Code));

    /// <summary>The flags as the person who filed the claim sees them: without the ones about limits.</summary>
    public static List<Flag> Veil(IEnumerable<Flag> flags) => flags.Where(f => !LimitCodes.Contains(f.Code)).ToList();

    /// <summary>The same, for flags already stored on a claim as JSON.</summary>
    public static string Veil(string flagsJson)
    {
        using var doc = JsonDocument.Parse(flagsJson);
        var kept = doc.RootElement.EnumerateArray()
            .Where(f => !(f.TryGetProperty("code", out var code) && LimitCodes.Contains(code.GetString())))
            .Select(f => f.GetRawText());
        return "[" + string.Join(",", kept) + "]";
    }

    /// <summary>What the limit flags stored on a claim say, one sentence each: for the alert and the audit trail.</summary>
    public static List<string> Limits(string flagsJson)
    {
        using var doc = JsonDocument.Parse(flagsJson);
        return doc.RootElement.EnumerateArray()
            .Where(f => f.TryGetProperty("code", out var code) && LimitCodes.Contains(code.GetString()))
            .Select(f => f.TryGetProperty("message", out var m) ? m.GetString() ?? "" : "")
            .Where(m => m.Length > 0).ToList();
    }

    private sealed class Rule
    {
        public Guid? CategoryId { get; set; }
        public Guid? GradeId { get; set; }
        public Guid? UserId { get; set; }
        public string? GradeName { get; set; }
        public string? CategoryName { get; set; }
        public decimal? MaxPerClaim { get; set; }
        public decimal? MaxPerMonth { get; set; }
        public decimal ReceiptRequiredAbove { get; set; }
        public int? MaxDaysToSubmit { get; set; }

        /// <summary>The most particular rule first: the person's, then their grade's, then the company's; within each, the category's before the general one.</summary>
        public int Rank => (UserId is not null ? 0 : GradeId is not null ? 2 : 4) + (CategoryId is not null ? 0 : 1);

        /// <summary>Where the limit comes from, for whoever reviews the claim: "Meals, grade Manager".</summary>
        public string Source => string.Join(", ", new[]
        {
            CategoryId is not null ? CategoryName : null,
            UserId is not null ? "set for this person" : GradeId is not null ? $"grade {GradeName}" : "company-wide",
        }.Where(p => p is not null));
    }

    public static async Task<List<Flag>> Evaluate(
        NpgsqlConnection conn, Guid companyId, Guid employeeId, Guid? claimId, Guid? categoryId,
        decimal amount, DateOnly spentOn, bool hasReceipt, string? vendor, NpgsqlTransaction? tx = null)
    {
        var flags = new List<Flag>();
        var rules = (await conn.QueryAsync<Rule>("""
            SELECT r.category_id, r.grade_id, r.user_id, g.name AS grade_name, k.name AS category_name,
                   r.max_per_claim, r.max_per_month, r.receipt_required_above, r.max_days_to_submit
            FROM policy_rule r LEFT JOIN grade g ON g.id = r.grade_id LEFT JOIN category k ON k.id = r.category_id
            WHERE r.company_id = @companyId AND (r.category_id IS NULL OR r.category_id = @categoryId)
              AND (r.user_id IS NULL OR r.user_id = @employeeId)
              AND (r.grade_id IS NULL OR r.grade_id = (SELECT grade_id FROM app_user WHERE id = @employeeId))
            """, new { companyId, categoryId, employeeId }, tx)).OrderBy(r => r.Rank).ToList();

        // The two limits: each comes from the most particular rule that sets it.
        var claimRule = rules.FirstOrDefault(r => r.MaxPerClaim is not null);
        var monthRule = rules.FirstOrDefault(r => r.MaxPerMonth is not null);
        // Receipts and lateness are company rules only; the category's wins field by field.
        var company = rules.FirstOrDefault(r => r is { UserId: null, GradeId: null, CategoryId: null });
        var specific = rules.FirstOrDefault(r => r is { UserId: null, GradeId: null, CategoryId: not null });
        var receiptAbove = specific?.ReceiptRequiredAbove ?? company?.ReceiptRequiredAbove ?? 0;
        var maxDays = specific?.MaxDaysToSubmit ?? company?.MaxDaysToSubmit;

        var today = DateOnly.FromDateTime(DateTime.UtcNow.AddHours(5.5)); // company day in IST; good enough for a date check

        if (spentOn > today)
            flags.Add(new("future_date", $"Spend date {spentOn:dd MMM yyyy} is in the future", "block"));

        if (amount > receiptAbove && !hasReceipt)
            flags.Add(new("receipt_missing", $"A receipt is required for claims above {receiptAbove:N0}", "block"));

        if (claimRule is { MaxPerClaim: { } cap } && amount > cap)
            flags.Add(new("over_claim_cap", $"Amount {amount:N2} exceeds the per-claim limit of {cap:N0} ({claimRule.Source})", "warn"));

        if (maxDays is { } days && spentOn.AddDays(days) < today)
            flags.Add(new("late_submission", $"Spent {(today.DayNumber - spentOn.DayNumber)} days ago; policy allows {days} days", "warn"));

        if (monthRule is { MaxPerMonth: { } monthCap })
        {
            // A limit set for a category counts that category's claims; a general one counts them all.
            var monthTotal = await conn.ExecuteScalarAsync<decimal>("""
                SELECT coalesce(sum(amount), 0) FROM claim
                WHERE employee_id = @employeeId AND period = @period AND status <> 'rejected' AND status <> 'draft'
                  AND kind = 'expense'  -- the daily allowance is an entitlement, not spending against the cap
                  AND (@claimId::uuid IS NULL OR id <> @claimId)
                  AND (@only::uuid IS NULL OR category_id = @only)
                """, new { employeeId, period = spentOn.ToString("yyyy-MM"), claimId, only = monthRule.CategoryId }, tx);
            if (monthTotal + amount > monthCap)
                flags.Add(new("over_month_cap", $"This takes the month to {monthTotal + amount:N2}, above the limit of {monthCap:N0} ({monthRule.Source})", "warn"));
        }

        if (!string.IsNullOrWhiteSpace(vendor))
        {
            var dup = await conn.ExecuteScalarAsync<int>("""
                SELECT count(*) FROM claim
                WHERE employee_id = @employeeId AND spent_on = @spentOn AND amount = @amount AND lower(vendor) = lower(@vendor)
                  AND status <> 'rejected' AND kind = 'expense' AND (@claimId::uuid IS NULL OR id <> @claimId)
                """, new { employeeId, spentOn, amount, vendor = vendor.Trim(), claimId }, tx);
            if (dup > 0)
                flags.Add(new("possible_duplicate", $"Another claim for {vendor.Trim()} on {spentOn:dd MMM} for the same amount exists", "warn"));
        }

        return flags;
    }
}

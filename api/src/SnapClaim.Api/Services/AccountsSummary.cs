using System.Globalization;
using System.Net;
using System.Text;
using Dapper;
using Npgsql;

namespace SnapClaim.Api.Services;

/// <summary>
/// One person's month, and nobody else's. For the accounts mailbox it is the
/// claims that were approved (cleared ones included), as a table with a total;
/// the same summary feeds the review screen and the mail, so what a reviewer
/// reads is what is sent. For an export it is every claim the person submitted,
/// each with where it stands, and the total still counts only the approved.
/// </summary>
public sealed class AccountsSummary(SnapClaimOptions options)
{
    public sealed class Person
    {
        public Guid Id { get; set; }
        public string FullName { get; set; } = "";
        public string? EmployeeCode { get; set; }
        public string? Department { get; set; }
        /// <summary>Who approves this person's claims, in order: "Priya Approver, then Meera Admin".</summary>
        public string? Approvers { get; set; }
    }

    public sealed class Line
    {
        public Guid Id { get; set; }
        public long ClaimNo { get; set; }
        /// <summary>'allowance' for a day's daily allowance: it needs no receipt and gets no page of its own in the PDF.</summary>
        public string Kind { get; set; } = "expense";
        public bool IsAllowance => Kind == Allowances.Kind;
        /// <summary>Who a meal was with, in words: "Team meal with Ravi Kumar" or "Client meal, 3 guests". Null for a meal of one's own.</summary>
        public string? MealKind { get; set; }
        public string? MealPeople { get; set; }
        public int? MealPax { get; set; }
        public string? Meal => MealOf.Read(MealKind, MealPeople, MealPax).Words;
        /// <summary>An allowance day: paid at the home amount or the offsite one, and whether an ask for offsite is still with an approver.</summary>
        public string Place { get; set; } = "home";
        public string? OffsiteStatus { get; set; }
        public DateOnly SpentOn { get; set; }
        public string Title { get; set; } = "";
        public string? Vendor { get; set; }
        public string Category { get; set; } = "";
        public string Status { get; set; } = "";
        public decimal Amount { get; set; }
        /// <summary>Everyone who approved it, in the order they did.</summary>
        public string? ApprovedBy { get; set; }
        public decimal TaxAmount { get; set; }
        public string? Notes { get; set; }
        public DateTime? DecidedAt { get; set; }
        public int ReceiptCount { get; set; }
        public string? DecidedByName { get; set; }
        public string? DecisionNote { get; set; }
        public int ApprovalLevels { get; set; }
        public int? WaitingLevel { get; set; }
        public string? WaitingOnName { get; set; }

        /// <summary>Approved or cleared: money the company owes the person.</summary>
        public bool IsPayable => Status is "approved" or "cleared";

        /// <summary>The status in one word, as it is written in the files.</summary>
        public string Word => Status switch { "approved" => "Approved", "cleared" => "Cleared", "rejected" => "Rejected", _ => "Pending" };

        /// <summary>Who stands behind that word: the approvers, whoever it is waiting on, or who rejected it and why.</summary>
        public string Detail => Status switch
        {
            "approved" or "cleared" when IsAllowance && Place != "offsite" => OffsiteStatus == "requested" ? $"Home amount; offsite asked, with {WaitingOnName ?? "the super admin"}" : "Added automatically",
            // Nobody's name on an approved claim means it needed no approval.
            "approved" or "cleared" => string.IsNullOrWhiteSpace(ApprovedBy) ? "Approved automatically" : $"By {ApprovedBy}",
            "rejected" => string.Join(": ", new[] { string.IsNullOrWhiteSpace(DecidedByName) ? null : $"By {DecidedByName}", DecisionNote }.Where(x => !string.IsNullOrWhiteSpace(x))),
            _ => WaitingOnName is null ? "No approver set" : ApprovalLevels > 1 ? $"With {WaitingOnName}, level {WaitingLevel} of {ApprovalLevels}" : $"With {WaitingOnName}",
        };
    }

    public sealed class Dispatch
    {
        public DateTime SentAt { get; set; }
        public string? SentByName { get; set; }
        public string ToEmail { get; set; } = "";
        public int ClaimCount { get; set; }
        public decimal TotalAmount { get; set; }
    }

    public sealed class Summary
    {
        public required Person Employee { get; init; }
        public required string Period { get; init; }
        public required string Company { get; init; }
        public required string Currency { get; init; }
        public required string Timezone { get; init; }
        /// <summary>False: only approved claims, for accounts. True: every submitted claim, for an export.</summary>
        public bool Everything { get; init; }
        public required List<Line> Lines { get; init; }
        public List<Line> Payable => Lines.Where(l => l.IsPayable).ToList();
        /// <summary>What is owed: the approved claims, whatever else is listed.</summary>
        public decimal Total => Lines.Where(l => l.IsPayable).Sum(l => l.Amount);
        /// <summary>Still with an approver. Not in the table for accounts; in an export, listed as pending.</summary>
        public int Pending { get; init; }
        public decimal PendingAmount { get; init; }
        public int Rejected { get; init; }
        public decimal RejectedAmount { get; init; }
        public Dispatch? LastSent { get; init; }
    }

    public sealed record Mail(string Subject, string Text, string Html);

    public async Task<Summary?> Load(NpgsqlConnection conn, Guid companyId, Guid employeeId, string period, bool everything = false)
    {
        string[] statuses = everything ? ["submitted", "approved", "cleared", "rejected"] : ["approved", "cleared"];
        var args = new { companyId, employeeId, period, statuses };
        var person = await conn.QuerySingleOrDefaultAsync<Person>($"""
            SELECT e.id, e.full_name, e.employee_code, e.department, {Approvals.NamesSql} AS approvers
            FROM app_user e
            WHERE e.id = @employeeId AND e.company_id = @companyId
            """, args);
        if (person is null) return null;

        var company = await conn.QuerySingleAsync<(string name, string currency, string timezone)>(
            "SELECT name, currency::text, timezone FROM company WHERE id = @companyId", args);
        var lines = (await conn.QueryAsync<Line>("""
            SELECT c.id, c.claim_no, c.kind, c.spent_on,
                   -- A day paid as offsite says so, and where the person went stands where a vendor would.
                   CASE WHEN c.kind = 'allowance' AND c.place = 'offsite' THEN 'Daily allowance, offsite' ELSE c.title END AS title,
                   CASE WHEN c.kind = 'allowance' AND c.place = 'offsite' THEN c.offsite_note ELSE c.vendor END AS vendor,
                   c.place, c.offsite_status, c.meal_kind, c.meal_people::text AS meal_people, c.meal_pax,
                   coalesce(k.name, 'Uncategorised') AS category,
                   c.status::text AS status, c.amount, c.tax_amount, c.notes, c.decided_at,
                   coalesce((SELECT string_agg(u.full_name, ', ' ORDER BY s.level) FROM claim_approval s JOIN app_user u ON u.id = coalesce(s.decided_by, s.approver_id)
                              WHERE s.claim_id = c.id AND s.status = 'approved'), d.full_name) AS approved_by,
                   d.full_name AS decided_by_name, c.decision_note,
                   (SELECT count(*) FROM receipt r WHERE r.claim_id = c.id)::int AS receipt_count,
                   (SELECT count(*) FROM claim_approval s WHERE s.claim_id = c.id)::int AS approval_levels,
                   w.level AS waiting_level, w.approver_name AS waiting_on_name
            FROM claim c LEFT JOIN category k ON k.id = c.category_id LEFT JOIN app_user d ON d.id = c.decided_by
            LEFT JOIN LATERAL (
                SELECT s.level, a.full_name AS approver_name FROM claim_approval s JOIN app_user a ON a.id = s.approver_id
                WHERE s.claim_id = c.id AND s.status = 'pending' AND (c.status = 'submitted' OR c.offsite_status = 'requested') ORDER BY s.level LIMIT 1) w ON true
            WHERE c.company_id = @companyId AND c.employee_id = @employeeId AND c.period = @period AND c.status = ANY(@statuses::claim_status[])
            ORDER BY c.spent_on, c.claim_no
            """, args)).ToList();
        var rest = await conn.QuerySingleAsync<(int pending, decimal pending_amount, int rejected, decimal rejected_amount)>("""
            SELECT count(*) FILTER (WHERE status = 'submitted')::int,
                   coalesce(sum(amount) FILTER (WHERE status = 'submitted'), 0),
                   count(*) FILTER (WHERE status = 'rejected')::int,
                   coalesce(sum(amount) FILTER (WHERE status = 'rejected'), 0)
            FROM claim WHERE company_id = @companyId AND employee_id = @employeeId AND period = @period
            """, args);
        var last = await conn.QuerySingleOrDefaultAsync<Dispatch>("""
            SELECT a.sent_at, u.full_name AS sent_by_name, a.to_email, a.claim_count, a.total_amount
            FROM accounts_dispatch a LEFT JOIN app_user u ON u.id = a.sent_by
            WHERE a.company_id = @companyId AND a.employee_id = @employeeId AND a.period = @period
            ORDER BY a.sent_at DESC LIMIT 1
            """, args);

        return new Summary
        {
            Employee = person, Period = period, Company = company.name, Currency = company.currency.Trim(), Timezone = company.timezone,
            Everything = everything, Lines = lines, Pending = rest.pending, PendingAmount = rest.pending_amount, Rejected = rest.rejected, RejectedAmount = rest.rejected_amount, LastSent = last,
        };
    }

    public static string Subject(Summary s) => $"Expense claims for {s.Employee.FullName}, {MonthName(s.Period)}: {Money(s.Total, s.Currency)}";

    /// <summary>The message itself: a plain-text version and the HTML table most mail programs show.</summary>
    public Mail Compose(Summary s, string senderName, string? note, bool withFiles = false)
    {
        const string attached = "Attached: this table as an Excel sheet, and a PDF with each claim on its own page, its receipt below the details.";
        var month = MonthName(s.Period);
        var total = Money(s.Total, s.Currency);
        var count = s.Lines.Count == 1 ? "1 claim" : $"{s.Lines.Count} claims";
        var sentOn = LocalNow(s.Timezone).ToString("d MMM yyyy, h:mm tt", CultureInfo.InvariantCulture);
        var leftOut = s.Pending == 0 ? null
            : $"Not included: {(s.Pending == 1 ? "1 claim" : $"{s.Pending} claims")} still awaiting approval ({Money(s.PendingAmount, s.Currency)}).";

        var facts = new List<(string Label, string Value)> { ("Employee", s.Employee.FullName) };
        if (!string.IsNullOrWhiteSpace(s.Employee.EmployeeCode)) facts.Add(("Employee code", s.Employee.EmployeeCode!));
        if (!string.IsNullOrWhiteSpace(s.Employee.Department)) facts.Add(("Department", s.Employee.Department!));
        if (!string.IsNullOrWhiteSpace(s.Employee.Approvers)) facts.Add(("Approvers", s.Employee.Approvers!));
        facts.Add(("Month", month));
        facts.Add(("Approved claims", s.Lines.Count.ToString(CultureInfo.InvariantCulture)));
        facts.Add(("Total payable", total));

        // ---- plain text ----
        var t = new StringBuilder();
        t.AppendLine("Expense claims for payment");
        t.AppendLine($"{s.Employee.FullName}, {month}");
        t.AppendLine();
        foreach (var (label, value) in facts) t.AppendLine($"{label}: {value}");
        if (note is not null) t.AppendLine().AppendLine($"Note from {senderName}: {note}");
        t.AppendLine();
        foreach (var l in s.Lines)
        {
            var what = string.IsNullOrWhiteSpace(l.Vendor) ? l.Title : $"{l.Title} ({l.Vendor})";
            t.AppendLine($"{Day(l.SpentOn)} | #{l.ClaimNo} | {what} | {l.Category} | {Money(l.Amount, s.Currency)}");
        }
        t.AppendLine($"Total | {count} | {total}");
        if (leftOut is not null) t.AppendLine().AppendLine(leftOut);
        if (withFiles) t.AppendLine().AppendLine(attached);
        t.AppendLine();
        t.AppendLine($"Sent by {senderName} from SnapClaim ({s.Company}) on {sentOn}. Reply to this message to reach them.");

        // ---- HTML ----
        const string cell = "padding:10px 12px;border-bottom:1px solid #E5E1D9;vertical-align:top;font-size:14px;line-height:20px;";
        const string head = "padding:10px 12px;background:#EFECE5;font-size:12px;line-height:16px;font-weight:600;color:#6B675F;text-align:left;";
        var h = new StringBuilder();
        h.Append($"""
            <!doctype html>
            <html><body style="margin:0;padding:32px 16px;background:#F6F4EF;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#242321;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;background:#FBFAF7;border:1px solid #E5E1D9;border-radius:20px;">
                  <tr><td style="padding:32px 32px 0;">
                    <p style="margin:0 0 20px;font-family:Georgia,'Times New Roman',serif;font-size:22px;">SnapClaim</p>
                    <h1 style="margin:0 0 8px;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:28px;line-height:36px;">Expense claims for payment</h1>
                    <p style="margin:0 0 24px;font-size:16px;line-height:24px;color:#6B675F;">{E(s.Employee.FullName)}, {E(month)}</p>
                    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            """);
        foreach (var (label, value) in facts)
        {
            var strong = label == "Total payable" ? "font-weight:600;" : "";
            h.Append($"""<tr><td style="padding:3px 24px 3px 0;font-size:14px;line-height:20px;color:#6B675F;white-space:nowrap;">{E(label)}</td><td style="padding:3px 0;font-size:14px;line-height:20px;{strong}">{E(value)}</td></tr>""");
        }
        h.Append("</table>");
        if (note is not null)
            h.Append($"""<p style="margin:0 0 24px;padding:12px 16px;background:#EFECE5;border-radius:12px;font-size:14px;line-height:22px;"><span style="color:#6B675F;">Note from {E(senderName)}:</span> {E(note).Replace("\n", "<br>")}</p>""");
        h.Append($"""
                  </td></tr>
                  <tr><td style="padding:0 20px;">
                    <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;border:1px solid #E5E1D9;">
                      <tr>
                        <th style="{head}">Date</th>
                        <th style="{head}">No.</th>
                        <th style="{head}">Claim</th>
                        <th style="{head}">Category</th>
                        <th style="{head}text-align:right;">Amount</th>
                      </tr>
            """);
        foreach (var l in s.Lines)
        {
            var under = string.Join(" · ", new[] { l.Vendor, l.Meal, string.IsNullOrWhiteSpace(l.ApprovedBy) ? null : $"Approved by {l.ApprovedBy}" }.Where(x => !string.IsNullOrWhiteSpace(x)));
            h.Append($"""
                      <tr>
                        <td style="{cell}white-space:nowrap;color:#6B675F;">{E(Day(l.SpentOn))}</td>
                        <td style="{cell}white-space:nowrap;color:#6B675F;">#{l.ClaimNo}</td>
                        <td style="{cell}">{E(l.Title)}{(under.Length > 0 ? $"""<br><span style="font-size:13px;color:#6B675F;">{E(under)}</span>""" : "")}</td>
                        <td style="{cell}">{E(l.Category)}</td>
                        <td style="{cell}white-space:nowrap;text-align:right;">{E(Money(l.Amount, s.Currency))}</td>
                      </tr>
                """);
        }
        h.Append($"""
                      <tr>
                        <td colspan="4" style="padding:12px;font-size:14px;line-height:20px;font-weight:600;">Total payable, {E(count)}</td>
                        <td style="padding:12px;font-size:16px;line-height:20px;font-weight:600;white-space:nowrap;text-align:right;">{E(total)}</td>
                      </tr>
                    </table>
                  </td></tr>
                  <tr><td style="padding:24px 32px 32px;">
            """);
        if (leftOut is not null) h.Append($"""<p style="margin:0 0 12px;font-size:14px;line-height:20px;color:#8A5A06;">{E(leftOut)}</p>""");
        if (withFiles) h.Append($"""<p style="margin:0 0 12px;font-size:14px;line-height:20px;">{E(attached)}</p>""");
        h.Append($"""
                    <p style="margin:0;font-size:13px;line-height:20px;color:#6B675F;">Sent by {E(senderName)} from SnapClaim ({E(s.Company)}) on {E(sentOn)}. Every claim above was approved in SnapClaim. Reply to this message to reach {E(senderName.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "them")}.</p>
            """);
        if (options.PublicUrl.Length > 0)
            h.Append($"""<p style="margin:12px 0 0;font-size:13px;line-height:20px;"><a href="{E(options.PublicUrl)}" style="color:#5C7563;">Open SnapClaim</a></p>""");
        h.Append("""
                  </td></tr>
                </table>
              </td></tr></table>
            </body></html>
            """);

        return new Mail(Subject(s), t.ToString(), h.ToString());
    }

    private static string E(string? s) => WebUtility.HtmlEncode(s ?? "");

    public static string MonthName(string period)
        => new DateOnly(int.Parse(period[..4], CultureInfo.InvariantCulture), int.Parse(period[5..], CultureInfo.InvariantCulture), 1).ToString("MMMM yyyy", CultureInfo.InvariantCulture);

    public static string Day(DateOnly d) => d.ToString("d MMM yyyy", CultureInfo.InvariantCulture);

    public static DateTime LocalNow(string timezone) => Local(DateTime.UtcNow, timezone);

    public static DateTime Local(DateTime utc, string timezone)
    {
        try { return TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(utc, DateTimeKind.Utc), TimeZoneInfo.FindSystemTimeZoneById(timezone)); }
        catch { return utc; }
    }

    /// <summary>
    /// Money for a reader in accounts: always two decimals, grouped the way the
    /// currency is read (lakhs and crores for rupees). Written by hand so it
    /// does not depend on the culture data the container happens to carry.
    /// </summary>
    public static string Money(decimal amount, string currency)
    {
        var fixedPoint = Math.Round(Math.Abs(amount), 2, MidpointRounding.AwayFromZero).ToString("0.00", CultureInfo.InvariantCulture);
        var whole = fixedPoint[..^3];
        var grouped = new StringBuilder();
        // The last three digits stand together; rupees then group in twos, everything else in threes.
        var step = currency == "INR" ? 2 : 3;
        var i = whole.Length;
        var take = 3;
        while (i > 0)
        {
            var from = Math.Max(0, i - take);
            grouped.Insert(0, whole[from..i] + (grouped.Length > 0 ? "," : ""));
            i = from;
            take = step;
        }
        var symbol = currency switch { "INR" => "₹", "USD" => "$", "EUR" => "€", "GBP" => "£", _ => currency + " " };
        return $"{(amount < 0 ? "-" : "")}{symbol}{grouped}{fixedPoint[^3..]}";
    }
}

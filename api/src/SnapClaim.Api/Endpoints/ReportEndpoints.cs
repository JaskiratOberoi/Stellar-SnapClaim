using System.Net.Mail;
using System.Text.RegularExpressions;
using Dapper;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>Month-end: summary, one person's month as an Excel sheet and a PDF, their approved claims mailed to accounts, and the close that clears approved claims.</summary>
public static partial class ReportEndpoints
{
    public sealed record CloseRequest(string? Note);
    public sealed record SendRequest(string? Note, int? ExpectedCount, decimal? ExpectedTotal);

    [GeneratedRegex(@"^\d{4}-(0[1-9]|1[0-2])$")]
    private static partial Regex PeriodPattern();

    public sealed class MonthRow
    {
        public string Period { get; set; } = "";
        public int Claims { get; set; }
        public int Submitted { get; set; }
        public int Approved { get; set; }
        public int Rejected { get; set; }
        public int Cleared { get; set; }
        public decimal ApprovedAmount { get; set; }
        public decimal ClearedAmount { get; set; }
        public decimal PendingAmount { get; set; }
        public DateTime? ClosedAt { get; set; }
        public string? ClosedByName { get; set; }
    }

    private const string MonthSql = """
        SELECT p.period,
               count(c.id)::int AS claims,
               count(c.id) FILTER (WHERE c.status = 'submitted')::int AS submitted,
               count(c.id) FILTER (WHERE c.status = 'approved')::int AS approved,
               count(c.id) FILTER (WHERE c.status = 'rejected')::int AS rejected,
               count(c.id) FILTER (WHERE c.status = 'cleared')::int AS cleared,
               coalesce(sum(c.amount) FILTER (WHERE c.status = 'approved'), 0) AS approved_amount,
               coalesce(sum(c.amount) FILTER (WHERE c.status = 'cleared'), 0) AS cleared_amount,
               coalesce(sum(c.amount) FILTER (WHERE c.status = 'submitted'), 0) AS pending_amount,
               mc.closed_at, u.full_name AS closed_by_name
        FROM (SELECT DISTINCT period FROM claim WHERE company_id = @companyId AND status <> 'draft'
              UNION SELECT period FROM month_close WHERE company_id = @companyId) p
        LEFT JOIN claim c ON c.company_id = @companyId AND c.period = p.period AND c.status <> 'draft'
        LEFT JOIN month_close mc ON mc.company_id = @companyId AND mc.period = p.period
        LEFT JOIN app_user u ON u.id = mc.closed_by
        """;

    public static void Map(RouteGroupBuilder api)
    {
        var g = api.MapGroup("/months").RequireAuthorization(Policies.Reviewer);

        g.MapGet("/", async (HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var rows = await conn.QueryAsync<MonthRow>(MonthSql + " GROUP BY p.period, mc.closed_at, u.full_name ORDER BY p.period DESC", new { companyId = me.CompanyId });
            return Results.Ok(new { items = rows });
        });

        g.MapGet("/{period}", async (string period, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var month = await conn.QuerySingleOrDefaultAsync<MonthRow>(MonthSql + " WHERE p.period = @period GROUP BY p.period, mc.closed_at, u.full_name", new { companyId = me.CompanyId, period })
                ?? new MonthRow { Period = period };
            var byEmployee = await conn.QueryAsync($"""
                SELECT e.id AS employee_id, e.full_name, e.employee_code, e.department, m.full_name AS manager_name,
                       {Approvals.NamesSql} AS approver_names,
                       count(*)::int AS claims,
                       count(*) FILTER (WHERE c.status = 'submitted')::int AS pending,
                       count(*) FILTER (WHERE c.status IN ('approved','cleared'))::int AS payable,
                       coalesce(sum(c.amount) FILTER (WHERE c.status IN ('approved','cleared')), 0) AS approved_amount,
                       coalesce(sum(c.amount) FILTER (WHERE c.status = 'submitted'), 0) AS pending_amount,
                       coalesce(sum(c.amount) FILTER (WHERE c.status = 'rejected'), 0) AS rejected_amount,
                       s.sent_at AS accounts_sent_at, s.total_amount AS accounts_sent_total
                FROM claim c JOIN app_user e ON e.id = c.employee_id LEFT JOIN app_user m ON m.id = e.manager_id
                LEFT JOIN LATERAL (SELECT a.sent_at, a.total_amount FROM accounts_dispatch a
                                   WHERE a.company_id = @companyId AND a.period = @period AND a.employee_id = e.id
                                   ORDER BY a.sent_at DESC LIMIT 1) s ON true
                WHERE c.company_id = @companyId AND c.period = @period AND c.status <> 'draft'
                GROUP BY e.id, e.full_name, e.employee_code, e.department, m.full_name, s.sent_at, s.total_amount ORDER BY approved_amount DESC
                """, new { companyId = me.CompanyId, period });
            var byCategory = await conn.QueryAsync("""
                SELECT coalesce(k.name, 'Uncategorised') AS category, count(*)::int AS claims,
                       coalesce(sum(c.amount) FILTER (WHERE c.status IN ('approved','cleared')), 0) AS approved_amount,
                       coalesce(sum(c.amount) FILTER (WHERE c.status = 'submitted'), 0) AS pending_amount
                FROM claim c LEFT JOIN category k ON k.id = c.category_id
                WHERE c.company_id = @companyId AND c.period = @period AND c.status <> 'draft'
                GROUP BY k.name ORDER BY approved_amount DESC
                """, new { companyId = me.CompanyId, period });
            var flagged = await conn.QueryAsync<ClaimEndpoints.ClaimRow>(ClaimEndpoints.ClaimSql + " WHERE c.company_id = @companyId AND c.period = @period AND c.status <> 'draft' AND c.policy_flags <> '[]'::jsonb ORDER BY c.amount DESC", new { companyId = me.CompanyId, period });
            return Results.Ok(new { month, by_employee = byEmployee, by_category = byCategory, 
                // An administrator's own claims come without what they are not told about them.
                flagged = flagged.Where(c => !ClaimEndpoints.Veiled(me, c) || PolicyEngine.Veil(c.PolicyFlags) != "[]").Select(c => ClaimEndpoints.Shape(c, default, ClaimEndpoints.Veiled(me, c))) });
        });

        // Export: one person's month, and nobody else's. Every claim they submitted, each with where it stands:
        // approved, pending or rejected. Only approved claims count toward the payable total.
        g.MapGet("/{period}/export/{employeeId:guid}", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period, everything: true) ?? throw ApiException.NotFound("Employee");
            return Results.Ok(new
            {
                period,
                employee = new { id = s.Employee.Id, full_name = s.Employee.FullName, employee_code = s.Employee.EmployeeCode, department = s.Employee.Department, approvers = s.Employee.Approvers },
                currency = s.Currency,
                rows = s.Lines.Select(l => new { claim_no = l.ClaimNo, kind = l.Kind, spent_on = l.SpentOn, title = l.Title, vendor = l.Vendor, category = l.Category, status = l.Status, detail = l.Detail, amount = l.Amount, receipts = l.ReceiptCount }),
                files = new object[]
                {
                    new { kind = "xlsx", name = AccountsFiles.XlsxName(s), path = $"/api/v1/months/{period}/export/{employeeId}/summary.xlsx" },
                    new { kind = "pdf", name = AccountsFiles.PdfName(s), path = $"/api/v1/months/{period}/export/{employeeId}/receipts.pdf" },
                },
                claim_count = s.Lines.Count,
                payable_count = s.Payable.Count,
                total = s.Total,
                pending = s.Pending,
                pending_amount = s.PendingAmount,
                rejected = s.Rejected,
                rejected_amount = s.RejectedAmount,
            });
        });

        g.MapGet("/{period}/export/{employeeId:guid}/summary.xlsx", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries, AccountsFiles files) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period, everything: true) ?? throw ApiException.NotFound("Employee");
            var bytes = files.Workbook(s, me.Name);
            await Audit.Log(conn, null, http, me, "month.export", "user", employeeId, $"Exported {s.Employee.FullName}'s {period} claims as an Excel sheet", new { period, claims = s.Lines.Count });
            return Results.File(bytes, AccountsFiles.XlsxType, AccountsFiles.XlsxName(s));
        });

        g.MapGet("/{period}/export/{employeeId:guid}/receipts.pdf", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries, AccountsFiles files) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period, everything: true) ?? throw ApiException.NotFound("Employee");
            var bytes = await files.Pdf(conn, s, me.Name);
            await Audit.Log(conn, null, http, me, "month.export", "user", employeeId, $"Exported {s.Employee.FullName}'s {period} claims as a PDF with receipts", new { period, claims = s.Lines.Count });
            return Results.File(bytes, AccountsFiles.PdfType, AccountsFiles.PdfName(s));
        });

        // Send to accounts, step one: the table a reviewer reads before anything is mailed.
        g.MapGet("/{period}/accounts/{employeeId:guid}", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries, Mailer mailer, SnapClaimOptions options) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period) ?? throw ApiException.NotFound("Employee");
            return Results.Ok(new
            {
                period,
                to = options.AccountsEmail.Length > 0 ? options.AccountsEmail : null,
                mail_ready = mailer.CanSend && options.AccountsEmail.Length > 0,
                subject = AccountsSummary.Subject(s),
                employee = new { id = s.Employee.Id, full_name = s.Employee.FullName, employee_code = s.Employee.EmployeeCode, department = s.Employee.Department, approvers = s.Employee.Approvers },
                currency = s.Currency,
                rows = s.Lines.Select(l => new { claim_no = l.ClaimNo, kind = l.Kind, spent_on = l.SpentOn, title = l.Title, vendor = l.Vendor, category = l.Category, status = l.Status, amount = l.Amount, approved_by = l.ApprovedBy, receipts = l.ReceiptCount }),
                // What will travel with the mail; each can be opened from the review screen first.
                attachments = new object[]
                {
                    new { kind = "xlsx", name = AccountsFiles.XlsxName(s), path = $"/api/v1/months/{period}/accounts/{employeeId}/summary.xlsx" },
                    new { kind = "pdf", name = AccountsFiles.PdfName(s), path = $"/api/v1/months/{period}/accounts/{employeeId}/receipts.pdf" },
                },
                claim_count = s.Lines.Count,
                total = s.Total,
                pending = s.Pending,
                pending_amount = s.PendingAmount,
                rejected = s.Rejected,
                last_sent = s.LastSent is null ? null : new { sent_at = s.LastSent.SentAt, sent_by_name = s.LastSent.SentByName, to_email = s.LastSent.ToEmail, claim_count = s.LastSent.ClaimCount, total_amount = s.LastSent.TotalAmount },
            });
        });

        // The two files as they would be attached, so the reviewer can open them before sending.
        g.MapGet("/{period}/accounts/{employeeId:guid}/summary.xlsx", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries, AccountsFiles files) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period) ?? throw ApiException.NotFound("Employee");
            await Audit.Log(conn, null, http, me, "accounts.download", "user", employeeId, $"Downloaded the Excel summary of {s.Employee.FullName}'s {period} approved claims", new { period, claims = s.Lines.Count });
            return Results.File(files.Workbook(s, me.Name), AccountsFiles.XlsxType, AccountsFiles.XlsxName(s));
        });

        g.MapGet("/{period}/accounts/{employeeId:guid}/receipts.pdf", async (string period, Guid employeeId, HttpContext http, Db db, AccountsSummary summaries, AccountsFiles files) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period) ?? throw ApiException.NotFound("Employee");
            await Audit.Log(conn, null, http, me, "accounts.download", "user", employeeId, $"Downloaded the receipts PDF of {s.Employee.FullName}'s {period} approved claims", new { period, claims = s.Lines.Count });
            return Results.File(await files.Pdf(conn, s, me.Name), AccountsFiles.PdfType, AccountsFiles.PdfName(s));
        });

        // Step two: mail it. The caller says what they reviewed (count and total); if the claims moved since, nothing is sent.
        g.MapPost("/{period}/accounts/{employeeId:guid}", async (string period, Guid employeeId, SendRequest? req, HttpContext http, Db db, AccountsSummary summaries, AccountsFiles files, Mailer mailer, SnapClaimOptions options) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            if (options.AccountsEmail.Length == 0) throw ApiException.Conflict("accounts_email_missing", "No accounts email address is set on the server yet");
            if (!mailer.CanSend) throw ApiException.Conflict("mail_off", "Email is not set up on the server yet");
            var note = string.IsNullOrWhiteSpace(req?.Note) ? null : req!.Note!.Trim();
            if (note is { Length: > 1000 }) throw ApiException.Validation("Keep the note under 1000 characters");

            await using var conn = await db.Open();
            var s = await summaries.Load(conn, me.CompanyId, employeeId, period) ?? throw ApiException.NotFound("Employee");
            if (s.Lines.Count == 0) throw ApiException.Validation("Nothing is approved for this person in this month yet");
            if ((req?.ExpectedCount is int n && n != s.Lines.Count) || (req?.ExpectedTotal is decimal t && t != s.Total))
                throw ApiException.Conflict("changed", "These claims changed while you were reviewing. Look at the table again before sending.");

            var sender = await conn.QuerySingleAsync<(string email, string full_name)>("SELECT email::text, full_name FROM app_user WHERE id = @id", new { id = me.UserId });
            MailAddress? replyTo = null;
            try { replyTo = new MailAddress(sender.email, sender.full_name); } catch (FormatException) { }
            var built = await files.Build(conn, s, sender.full_name);
            if (built.Xlsx.Length + built.Pdf.Length > AccountsFiles.MailLimitBytes)
                throw ApiException.Conflict("too_large", "The receipts for this month are too large to fit in one email. Download the PDF from this screen and share it with accounts another way.");
            var mail = summaries.Compose(s, sender.full_name, note, withFiles: true);
            Mailer.MailFile[] attach = [new(built.XlsxName, AccountsFiles.XlsxType, built.Xlsx), new(built.PdfName, AccountsFiles.PdfType, built.Pdf)];
            if (!await mailer.Send(options.AccountsEmail, "Accounts", mail.Subject, mail.Text, mail.Html, replyTo, attach))
                throw new ApiException(502, "mail_failed", "The mail server did not accept the message, so nothing was sent. Try again in a minute.");

            var sentAt = await conn.ExecuteScalarAsync<DateTime>("""
                INSERT INTO accounts_dispatch(company_id, employee_id, period, sent_by, to_email, claim_count, total_amount, note)
                VALUES (@companyId, @employeeId, @period, @userId, @to, @count, @total, @note) RETURNING sent_at
                """, new { companyId = me.CompanyId, employeeId, period, userId = me.UserId, to = options.AccountsEmail, count = s.Lines.Count, total = s.Total, note });
            await Audit.Log(conn, null, http, me, "accounts.send", "user", employeeId,
                $"Sent {s.Employee.FullName}'s {period} claims to accounts ({s.Lines.Count} claim(s), {AccountsSummary.Money(s.Total, s.Currency)})",
                new { period, to = options.AccountsEmail, claims = s.Lines.Count, total = s.Total, note, xlsx_bytes = built.Xlsx.Length, pdf_bytes = built.Pdf.Length });
            return Results.Ok(new { ok = true, to = options.AccountsEmail, sent_at = sentAt, claim_count = s.Lines.Count, total = s.Total, attachments = new[] { built.XlsxName, built.PdfName } });
        });

        // Director's approval of the month: every approved claim becomes cleared. Idempotent; pending claims are left alone and reported.
        g.MapPost("/{period}/close", async (string period, CloseRequest? req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            CheckPeriod(period);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var ids = (await conn.QueryAsync<Guid>("SELECT id FROM claim WHERE company_id = @companyId AND period = @period AND status = 'approved' FOR UPDATE", new { companyId = me.CompanyId, period }, tx)).ToList();
            foreach (var id in ids)
            {
                await conn.ExecuteAsync("UPDATE claim SET status = 'cleared', cleared_by = @userId, cleared_at = now(), updated_at = now() WHERE id = @id", new { id, userId = me.UserId }, tx);
                await ClaimEndpoints.Event(conn, tx, id, me.UserId, "cleared", req?.Note?.Trim(), http: http);
            }
            var totals = await conn.QuerySingleAsync<(int n, decimal amount)>("SELECT count(*)::int, coalesce(sum(amount), 0) FROM claim WHERE company_id = @companyId AND period = @period AND status = 'cleared'", new { companyId = me.CompanyId, period }, tx);
            var pending = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM claim WHERE company_id = @companyId AND period = @period AND status = 'submitted'", new { companyId = me.CompanyId, period }, tx);
            await conn.ExecuteAsync("""
                INSERT INTO month_close(company_id, period, closed_by, claim_count, total_amount, note) VALUES (@companyId, @period, @userId, @n, @amount, @note)
                ON CONFLICT (company_id, period) DO UPDATE SET closed_by = EXCLUDED.closed_by, closed_at = now(), claim_count = EXCLUDED.claim_count, total_amount = EXCLUDED.total_amount, note = coalesce(EXCLUDED.note, month_close.note)
                """, new { companyId = me.CompanyId, period, userId = me.UserId, totals.n, totals.amount, note = req?.Note?.Trim() }, tx);
            await Audit.Log(conn, tx, http, me, "month.close", "month", period, $"Closed {period}: cleared {ids.Count} approved claim(s)", new { newly_cleared = ids.Count, still_pending = pending, note = req?.Note?.Trim() });
            await tx.CommitAsync();
            return Results.Ok(new { period, newly_cleared = ids.Count, cleared_total = totals.n, cleared_amount = totals.amount, still_pending = pending });
        });
    }

    private static void CheckPeriod(string period)
    {
        if (!PeriodPattern().IsMatch(period)) throw ApiException.Validation("period must be YYYY-MM");
    }
}

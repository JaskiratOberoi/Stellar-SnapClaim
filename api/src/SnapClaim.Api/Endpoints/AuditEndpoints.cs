using System.Globalization;
using System.Text.Json;
using ClosedXML.Excel;
using Dapper;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

/// <summary>
/// The audit trail for admins and the super admin: every action anyone took,
/// newest first, with who, when, from where, and for an edit what changed
/// field by field. It can be narrowed by kind, person, words and dates, and
/// taken away as an Excel sheet.
/// </summary>
public static class AuditEndpoints
{
    public sealed record Entry(long Id, Guid? ActorId, string ActorName, string Action, string? EntityType, string? EntityId, string Summary, string Details, string? Ip, string? UserAgent, DateTime CreatedAt);

    private const int MostExported = 20_000;

    /// <summary>The filters every audit route shares: ?prefix=claim.  ?actor_id=  ?q=  ?from=2026-12-01  ?to=2026-12-31 (the company's days).</summary>
    private static (string where, object args) Filter(Current me, string? prefix, Guid? actorId, string? q, DateOnly? from, DateOnly? to, int take, int skip)
    {
        var where = new List<string> { "company_id = @companyId" };
        if (!string.IsNullOrWhiteSpace(prefix)) where.Add("action LIKE @prefix || '%'");
        if (actorId is not null) where.Add("actor_id = @actorId");
        if (!string.IsNullOrWhiteSpace(q)) where.Add("(summary ILIKE '%' || @q || '%' OR actor_name ILIKE '%' || @q || '%' OR entity_id = @q OR action ILIKE '%' || @q || '%' OR details::text ILIKE '%' || @q || '%')");
        const string day = "(created_at AT TIME ZONE (SELECT timezone FROM company WHERE id = @companyId))::date";
        if (from is not null) where.Add($"{day} >= @from");
        if (to is not null) where.Add($"{day} <= @to");
        return ("WHERE " + string.Join(" AND ", where), new { companyId = me.CompanyId, prefix = prefix?.Trim(), actorId, q = q?.Trim(), from, to, take, skip });
    }

    private const string Columns = "id, actor_id, actor_name, action, entity_type, entity_id, summary, details::text AS details, ip, user_agent, created_at";

    public static void Map(RouteGroupBuilder api)
    {
        var g = api.MapGroup("/audit").RequireAuthorization(Policies.Reviewer);

        g.MapGet("/", async (HttpContext http, Db db, string? prefix, Guid? actorId, string? q, DateOnly? from, DateOnly? to, int? limit, int? offset) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var (where, args) = Filter(me, prefix, actorId, q, from, to, Math.Clamp(limit ?? 50, 1, 200), Math.Max(0, offset ?? 0));
            var total = await conn.ExecuteScalarAsync<int>($"SELECT count(*) FROM audit_log {where}", args);
            var rows = await conn.QueryAsync<Entry>($"SELECT {Columns} FROM audit_log {where} ORDER BY created_at DESC, id DESC LIMIT @take OFFSET @skip", args);
            return Results.Ok(new
            {
                items = rows.Select(r => new
                {
                    id = r.Id, actor_id = r.ActorId, actor_name = r.ActorName, action = r.Action, entity_type = r.EntityType, entity_id = r.EntityId,
                    summary = r.Summary, details = JsonDocument.Parse(r.Details).RootElement.Clone(), ip = r.Ip, user_agent = r.UserAgent, created_at = r.CreatedAt,
                }),
                total,
            });
        });

        // The same entries as a sheet, oldest first so it reads as a record. Taking it is itself recorded.
        g.MapGet("/export.xlsx", async (HttpContext http, Db db, string? prefix, Guid? actorId, string? q, DateOnly? from, DateOnly? to) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var (where, args) = Filter(me, prefix, actorId, q, from, to, MostExported, 0);
            var rows = (await conn.QueryAsync<Entry>($"SELECT {Columns} FROM audit_log {where} ORDER BY created_at DESC, id DESC LIMIT @take", args)).Reverse().ToList();
            var company = await conn.QuerySingleAsync<(string name, string timezone)>("SELECT name, timezone FROM company WHERE id = @id", new { id = me.CompanyId });

            using var wb = new XLWorkbook();
            var w = wb.Worksheets.Add("Audit trail");
            w.Cell(1, 1).Value = $"{company.name}: audit trail";
            w.Cell(1, 1).Style.Font.SetBold().Font.SetFontSize(14);
            var scope = string.Join(", ", new[]
            {
                from is null && to is null ? "all dates" : $"{from?.ToString("d MMM yyyy", CultureInfo.InvariantCulture) ?? "the start"} to {to?.ToString("d MMM yyyy", CultureInfo.InvariantCulture) ?? "today"}",
                string.IsNullOrWhiteSpace(prefix) ? null : $"kind {prefix.Trim().TrimEnd('.')}",
                string.IsNullOrWhiteSpace(q) ? null : $"matching \"{q.Trim()}\"",
            }.Where(x => x is not null));
            w.Cell(2, 1).Value = $"{rows.Count} entr{(rows.Count == 1 ? "y" : "ies")}, {scope}. Taken by {me.Name} on {AccountsSummary.LocalNow(company.timezone).ToString("d MMM yyyy, h:mm tt", CultureInfo.InvariantCulture)}.";
            w.Cell(2, 1).Style.Font.SetFontColor(XLColor.FromHtml("#6B675F"));

            const int head = 4;
            string[] headers = ["When", "Who", "Action", "What happened", "What changed", "Record", "From (IP address)", "Device"];
            for (var i = 0; i < headers.Length; i++) w.Cell(head, i + 1).Value = headers[i];
            w.Range(head, 1, head, headers.Length).Style.Font.SetBold().Fill.SetBackgroundColor(XLColor.FromHtml("#EFECE5"));
            var row = head + 1;
            foreach (var e in rows)
            {
                w.Cell(row, 1).Value = AccountsSummary.Local(e.CreatedAt, company.timezone);
                w.Cell(row, 1).Style.DateFormat.Format = "dd-mmm-yyyy hh:mm:ss";
                w.Cell(row, 2).Value = string.IsNullOrEmpty(e.ActorName) ? "System" : e.ActorName;
                w.Cell(row, 3).Value = e.Action;
                w.Cell(row, 4).Value = e.Summary;
                w.Cell(row, 5).Value = Changed(e.Details);
                w.Cell(row, 6).Value = e.EntityType is null ? "" : $"{e.EntityType} {e.EntityId}";
                w.Cell(row, 7).Value = e.Ip ?? "";
                w.Cell(row, 8).Value = e.UserAgent ?? "";
                row++;
            }
            double[] widths = [21, 24, 24, 70, 60, 46, 18, 40];
            for (var i = 0; i < widths.Length; i++) w.Column(i + 1).Width = widths[i];
            w.Range(head + 1, 4, Math.Max(row - 1, head + 1), 5).Style.Alignment.SetWrapText();
            w.Range(head, 1, Math.Max(row - 1, head), headers.Length).Style.Alignment.SetVertical(XLAlignmentVerticalValues.Top);
            if (rows.Count > 0) w.Range(head, 1, row - 1, headers.Length).SetAutoFilter();
            w.SheetView.FreezeRows(head);

            using var ms = new MemoryStream();
            wb.SaveAs(ms);
            await Audit.Log(conn, null, http, me, "audit.export", "audit", null, $"Exported the audit trail ({rows.Count} entries, {scope})", new { entries = rows.Count, prefix, q, from, to });
            return Results.File(ms.ToArray(), AccountsFiles.XlsxType, $"SnapClaim-audit-trail-{AccountsSummary.LocalNow(company.timezone):yyyy-MM-dd}.xlsx");
        });
    }

    /// <summary>An entry's details in words: "Amount: 1800.00 → 1750.00; Vendor: (none) → Saravana Bhavan" for an edit, the bare details otherwise.</summary>
    public static string Changed(string detailsJson)
    {
        using var doc = JsonDocument.Parse(detailsJson);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object) return "";
        if (root.TryGetProperty("changes", out var changes) && changes.ValueKind == JsonValueKind.Array)
        {
            static string Value(JsonElement change, string name) => change.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()! : "(none)";
            return string.Join("; ", changes.EnumerateArray().Select(c => $"{Value(c, "label")}: {Value(c, "from")} → {Value(c, "to")}"));
        }
        var rest = string.Join("; ", root.EnumerateObject().Where(p => p.Value.ValueKind is not (JsonValueKind.Null or JsonValueKind.Object or JsonValueKind.Array)).Select(p => $"{p.Name.Replace('_', ' ')}: {p.Value}"));
        return rest.Length > 500 ? rest[..500] + "…" : rest;
    }
}

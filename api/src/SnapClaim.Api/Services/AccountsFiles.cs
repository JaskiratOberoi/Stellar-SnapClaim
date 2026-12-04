using System.Globalization;
using System.Reflection;
using System.Text.RegularExpressions;
using ClosedXML.Excel;
using Dapper;
using Npgsql;
using PdfSharp.Drawing;
using PdfSharp.Fonts;
using PdfSharp.Pdf;
using PdfSharp.Pdf.IO;
using SkiaSharp;

namespace SnapClaim.Api.Services;

/// <summary>
/// One person's month as two files: an Excel sheet of their claims (date,
/// expense, type, amount, receipt Y/N), and a PDF with one page per receipt,
/// the claim's details on top and the receipt below. Both are built from the
/// same summary the reviewer reads. For "Send to accounts" that is the approved
/// claims; for an export it is every submitted claim, each with its status.
/// </summary>
public sealed partial class AccountsFiles(ILogger<AccountsFiles> log)
{
    public sealed record Built(string XlsxName, byte[] Xlsx, string PdfName, byte[] Pdf);

    public const string XlsxType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    public const string PdfType = "application/pdf";

    /// <summary>Past this the PDF is rebuilt with smaller receipt images.</summary>
    private const int RoomyBytes = 12 * 1024 * 1024;
    /// <summary>Past this the two files will not fit in one mail (mail servers stop near 25 to 30 MB once encoded).</summary>
    public const int MailLimitBytes = 18 * 1024 * 1024;

    /// <summary>How hard receipt images are squeezed: the long side in pixels, and the JPEG quality.</summary>
    private sealed record Squeeze(int MaxSide, int Quality)
    {
        public static readonly Squeeze Clear = new(1800, 78);
        public static readonly Squeeze Tight = new(1250, 60);
    }

    [GeneratedRegex(@"[^A-Za-z0-9]+")]
    private static partial Regex NotFileSafe();

    public static string FileStem(AccountsSummary.Summary s)
    {
        var name = NotFileSafe().Replace(s.Employee.FullName, "-").Trim('-');
        return $"{(s.Everything ? "Expenses" : "Expense-claims")}-{(name.Length > 0 ? name : "employee")}-{s.Period}";
    }

    public static string XlsxName(AccountsSummary.Summary s) => FileStem(s) + ".xlsx";
    public static string PdfName(AccountsSummary.Summary s) => FileStem(s) + "-receipts.pdf";

    /// <summary>Both files, with the PDF squeezed harder if the first attempt is too heavy to mail comfortably.</summary>
    public async Task<Built> Build(NpgsqlConnection conn, AccountsSummary.Summary s, string preparedBy)
    {
        var xlsx = Workbook(s, preparedBy);
        var pdf = await Pdf(conn, s, preparedBy);
        return new Built(XlsxName(s), xlsx, PdfName(s), pdf);
    }

    // ------------------------------------------------------------------ Excel

    public byte[] Workbook(AccountsSummary.Summary s, string preparedBy)
    {
        using var wb = new XLWorkbook();
        var w = wb.Worksheets.Add("Expenses");
        var ink = XLColor.FromHtml("#242321");
        var muted = XLColor.FromHtml("#6B675F");
        var rule = XLColor.FromHtml("#D9D4CA");

        var all = s.Everything;
        w.Cell(1, 1).Value = all ? "Expense claims" : "Expense claims for payment";
        w.Cell(1, 1).Style.Font.SetBold().Font.SetFontSize(14);
        var who = string.IsNullOrWhiteSpace(s.Employee.EmployeeCode) ? s.Employee.FullName : $"{s.Employee.FullName} ({s.Employee.EmployeeCode})";
        w.Cell(2, 1).Value = $"{who}, {AccountsSummary.MonthName(s.Period)}";
        w.Cell(3, 1).Value = $"{s.Company}. Prepared by {preparedBy} on {AccountsSummary.LocalNow(s.Timezone).ToString("d MMM yyyy, h:mm tt", CultureInfo.InvariantCulture)}.";
        w.Cell(3, 1).Style.Font.SetFontColor(muted);

        const int head = 5;
        // An export adds where each claim stands; the sheet for accounts lists only approved claims, so it has no need to.
        string[] headers = all
            ? ["Date", "Expense", "Type", $"Amount ({s.Currency})", "Status", "Approval", "Receipt attached (Y/N)", "Claim no."]
            : ["Date", "Expense", "Type", $"Amount ({s.Currency})", "Receipt attached (Y/N)", "Claim no."];
        int cReceipt = all ? 7 : 5, cNo = all ? 8 : 6;
        for (var i = 0; i < headers.Length; i++) w.Cell(head, i + 1).Value = headers[i];
        var headRange = w.Range(head, 1, head, headers.Length);
        headRange.Style.Font.SetBold().Font.SetFontColor(ink).Fill.SetBackgroundColor(XLColor.FromHtml("#EFECE5"));
        headRange.Style.Border.SetBottomBorder(XLBorderStyleValues.Thin).Border.SetBottomBorderColor(rule);
        headRange.Style.Alignment.SetVertical(XLAlignmentVerticalValues.Center).Alignment.SetWrapText();

        var row = head + 1;
        foreach (var l in s.Lines)
        {
            w.Cell(row, 1).Value = l.SpentOn.ToDateTime(TimeOnly.MinValue);
            w.Cell(row, 1).Style.DateFormat.Format = "dd-mmm-yyyy";
            w.Cell(row, 2).Value = (string.IsNullOrWhiteSpace(l.Vendor) ? l.Title : $"{l.Title} ({l.Vendor})") + (l.Meal is null ? "" : $". {l.Meal}");
            w.Cell(row, 3).Value = l.Category;
            w.Cell(row, 4).Value = l.Amount;
            if (all)
            {
                w.Cell(row, 5).Value = l.Word;
                w.Cell(row, 6).Value = l.Detail;
                if (!l.IsPayable) w.Range(row, 4, row, 6).Style.Font.SetFontColor(l.Status == "rejected" ? muted : XLColor.FromHtml("#8A5A06"));
            }
            w.Cell(row, cReceipt).Value = l.IsAllowance ? "NA" : l.ReceiptCount > 0 ? "Y" : "N";
            w.Cell(row, cNo).Value = l.ClaimNo;
            w.Range(row, 1, row, headers.Length).Style.Border.SetBottomBorder(XLBorderStyleValues.Hair).Border.SetBottomBorderColor(rule);
            row++;
        }
        var last = row - 1;
        static string Count(int n) => n == 1 ? "1 claim" : $"{n} claims";
        if (!all)
        {
            w.Cell(row, 3).Value = $"Total, {Count(s.Lines.Count)}";
            if (s.Lines.Count > 0) w.Cell(row, 4).FormulaA1 = $"SUM(D{head + 1}:D{last})";
            else w.Cell(row, 4).Value = 0;
        }
        else
        {
            // Three totals, each a formula over the Status column, so the sheet still adds up if someone edits it.
            string Sum(params string[] words) => s.Lines.Count == 0 ? "0" : string.Join("+", words.Select(word => $"SUMIF(E{head + 1}:E{last},\"{word}\",D{head + 1}:D{last})"));
            w.Cell(row, 3).Value = $"Approved, payable ({Count(s.Payable.Count)})";
            w.Cell(row, 4).FormulaA1 = Sum("Approved", "Cleared");
            w.Cell(row + 1, 3).Value = $"Pending approval ({Count(s.Pending)})";
            w.Cell(row + 1, 4).FormulaA1 = Sum("Pending");
            w.Cell(row + 2, 3).Value = $"Rejected ({Count(s.Rejected)})";
            w.Cell(row + 2, 4).FormulaA1 = Sum("Rejected");
            w.Range(row + 1, 1, row + 2, headers.Length).Style.Font.SetFontColor(muted);
        }
        w.Range(row, 1, row, headers.Length).Style.Font.SetBold().Border.SetTopBorder(XLBorderStyleValues.Thin).Border.SetTopBorderColor(ink);
        var foot = all ? row + 2 : row;
        w.Range(head + 1, 4, foot, 4).Style.NumberFormat.Format = "#,##0.00";
        w.Range(head, cReceipt, foot, cNo).Style.Alignment.SetHorizontal(XLAlignmentHorizontalValues.Center);
        w.Range(head, 4, head, 4).Style.Alignment.SetHorizontal(XLAlignmentHorizontalValues.Right);
        w.Range(head + 1, 1, foot, headers.Length).Style.Alignment.SetVertical(XLAlignmentVerticalValues.Top);
        w.Range(head + 1, 2, foot, 2).Style.Alignment.SetWrapText();
        if (all) w.Range(head + 1, 6, foot, 6).Style.Alignment.SetWrapText();

        if (s.Pending > 0 && !all)
        {
            w.Cell(row + 2, 1).Value = $"Not included: {(s.Pending == 1 ? "1 claim" : $"{s.Pending} claims")} still awaiting approval ({AccountsSummary.Money(s.PendingAmount, s.Currency)}).";
            w.Cell(row + 2, 1).Style.Font.SetFontColor(XLColor.FromHtml("#8A5A06"));
        }

        // Fixed widths: the heading lines in column A would otherwise stretch the date column.
        w.Column(1).Width = 14;
        w.Column(2).Width = 46;
        w.Column(3).Width = 24;
        w.Column(4).Width = 16;
        if (all)
        {
            w.Column(5).Width = 12;
            w.Column(6).Width = 38;
        }
        w.Column(cReceipt).Width = 15;
        w.Column(cNo).Width = 11;
        w.Row(head).Height = 32;
        w.SheetView.FreezeRows(head);
        w.PageSetup.PageOrientation = XLPageOrientation.Portrait;
        w.PageSetup.PaperSize = XLPaperSize.A4Paper;
        w.PageSetup.FitToPages(1, 0);
        w.PageSetup.SetRowsToRepeatAtTop(head, head);

        using var ms = new MemoryStream();
        // The total is a formula; store its value too, for mail previews that do not calculate.
        wb.SaveAs(ms, new SaveOptions { EvaluateFormulasBeforeSaving = true });
        return ms.ToArray();
    }

    // -------------------------------------------------------------------- PDF

    private sealed class ReceiptRef
    {
        public Guid Id { get; set; }
        public Guid ClaimId { get; set; }
        public string ContentType { get; set; } = "";
        public int ByteSize { get; set; }
    }

    public async Task<byte[]> Pdf(NpgsqlConnection conn, AccountsSummary.Summary s, string preparedBy)
    {
        var receipts = (await conn.QueryAsync<ReceiptRef>(
            "SELECT id, claim_id, content_type, byte_size FROM receipt WHERE claim_id = ANY(@ids) ORDER BY created_at, id",
            new { ids = s.Lines.Select(l => l.Id).ToArray() })).ToLookup(r => r.ClaimId);

        // Clear images first, tighter ones if that is too heavy to mail. If a receipt that is itself a PDF
        // breaks the file as it is written, once more with those named on their pages instead of placed.
        byte[]? pdf = null;
        var squeeze = Squeeze.Clear;
        var placePdfs = true;
        for (var attempt = 0; attempt < 4; attempt++)
        {
            try
            {
                pdf = await Render(conn, s, preparedBy, receipts, squeeze, placePdfs);
                if (pdf.Length <= RoomyBytes || squeeze == Squeeze.Tight) break;
                squeeze = Squeeze.Tight;
            }
            catch (Exception ex) when (placePdfs && ex is not NpgsqlException)
            {
                log.LogWarning(ex, "Could not write the receipts PDF for {Employee} {Period} with PDF receipts placed; trying again without", s.Employee.Id, s.Period);
                placePdfs = false;
            }
        }
        return pdf ?? throw new InvalidOperationException("The receipts PDF could not be written");
    }

    private const double PageW = 595, PageH = 842, Margin = 44, FootH = 30;
    private static readonly XColor Ink = XColor.FromArgb(0x24, 0x23, 0x21);
    private static readonly XColor Muted = XColor.FromArgb(0x6B, 0x67, 0x5F);
    private static readonly XColor Rule = XColor.FromArgb(0xD9, 0xD4, 0xCA);
    private static readonly XColor Wash = XColor.FromArgb(0xEF, 0xEC, 0xE5);
    private static readonly XColor Amber = XColor.FromArgb(0x8A, 0x5A, 0x06);

    private sealed class Styles
    {
        public readonly XFont Brand = new(Faces.Serif, 13);
        public readonly XFont Title = new(Faces.Serif, 24);
        public readonly XFont ClaimTitle = new(Faces.Serif, 17);
        public readonly XFont Body = new(Faces.Sans, 9.5);
        public readonly XFont BodyStrong = new(Faces.Sans, 9.5, XFontStyleEx.Bold);
        public readonly XFont Label = new(Faces.Sans, 8);
        public readonly XFont LabelStrong = new(Faces.Sans, 8, XFontStyleEx.Bold);
        public readonly XFont Sub = new(Faces.Sans, 11);
        public readonly XFont Amount = new(Faces.Sans, 15, XFontStyleEx.Bold);
    }

    private async Task<byte[]> Render(NpgsqlConnection conn, AccountsSummary.Summary s, string preparedBy, ILookup<Guid, ReceiptRef> receipts, Squeeze squeeze, bool placePdfs)
    {
        Faces.Use();
        using var doc = new PdfDocument();
        doc.Info.Title = $"Expense claims for {s.Employee.FullName}, {AccountsSummary.MonthName(s.Period)}";
        doc.Info.Author = preparedBy;
        doc.Info.Creator = "SnapClaim";
        doc.Options.CompressContentStreams = true;
        var type = new Styles();
        // Streams behind placed images and PDFs stay open until the document is saved.
        var keep = new List<IDisposable>();
        try
        {
            Cover(doc, s, preparedBy, type);
            foreach (var line in s.Lines)
            {
                // A day's allowance has no receipt to show; it is a row in the table and nothing more.
                if (line.IsAllowance) continue;
                var mine = receipts[line.Id].ToList();
                if (mine.Count == 0)
                {
                    ClaimPage(doc, s, line, type, "No receipt", (g, area) => Placard(g, type, area, "No receipt was attached to this claim."));
                    continue;
                }
                for (var i = 0; i < mine.Count; i++)
                {
                    var r = mine[i];
                    var which = mine.Count == 1 ? "Receipt" : $"Receipt {i + 1} of {mine.Count}";
                    var data = await conn.ExecuteScalarAsync<byte[]>("SELECT data FROM receipt WHERE id = @id", new { id = r.Id }) ?? [];
                    if (r.ContentType == "application/pdf") PdfReceipt(doc, s, line, type, which, data, placePdfs, keep);
                    else ImageReceipt(doc, s, line, type, which, data, r.ContentType, squeeze, keep);
                }
            }

            // Footers last, once the page count is known.
            for (var i = 0; i < doc.PageCount; i++)
            {
                using var g = XGraphics.FromPdfPage(doc.Pages[i], XGraphicsPdfPageOptions.Append);
                var y = PageH - Margin + 6;
                g.DrawLine(new XPen(Rule, 0.5), Margin, y - 12, PageW - Margin, y - 12);
                g.DrawString($"{s.Employee.FullName}, {AccountsSummary.MonthName(s.Period)}. Prepared in SnapClaim for {s.Company}.", type.Label, new XSolidBrush(Muted), new XPoint(Margin, y));
                g.DrawString($"Page {i + 1} of {doc.PageCount}", type.Label, new XSolidBrush(Muted), new XRect(Margin, y - 8, PageW - 2 * Margin, 10), XStringFormats.TopRight);
            }

            using var ms = new MemoryStream();
            doc.Save(ms, false);
            return ms.ToArray();
        }
        finally
        {
            foreach (var d in keep) d.Dispose();
        }
    }

    private static PdfPage NewPage(PdfDocument doc)
    {
        var page = doc.AddPage();
        page.Width = XUnit.FromPoint(PageW);
        page.Height = XUnit.FromPoint(PageH);
        return page;
    }

    // ---- first page(s): who, which month, and the table ----

    private static void Cover(PdfDocument doc, AccountsSummary.Summary s, string preparedBy, Styles type)
    {
        var ink = new XSolidBrush(Ink);
        var muted = new XSolidBrush(Muted);
        var month = AccountsSummary.MonthName(s.Period);
        var g = XGraphics.FromPdfPage(NewPage(doc));
        var y = Margin + 10;
        g.DrawString("SnapClaim", type.Brand, ink, new XPoint(Margin, y));
        y += 40;
        var all = s.Everything;
        static string Count(int n) => n == 1 ? "1 claim" : $"{n} claims";
        g.DrawString(all ? "Expense claims" : "Expense claims for payment", type.Title, ink, new XPoint(Margin, y));
        y += 20;
        g.DrawString($"{s.Employee.FullName}, {month}", type.Sub, muted, new XPoint(Margin, y));
        y += 26;

        var facts = new List<(string, string)> { ("Employee", s.Employee.FullName) };
        if (!string.IsNullOrWhiteSpace(s.Employee.EmployeeCode)) facts.Add(("Employee code", s.Employee.EmployeeCode!));
        if (!string.IsNullOrWhiteSpace(s.Employee.Department)) facts.Add(("Department", s.Employee.Department!));
        if (!string.IsNullOrWhiteSpace(s.Employee.Approvers)) facts.Add(("Approvers", s.Employee.Approvers!));
        facts.Add(("Month", month));
        facts.Add(("Approved claims", s.Payable.Count.ToString(CultureInfo.InvariantCulture)));
        facts.Add(("Total payable", AccountsSummary.Money(s.Total, s.Currency)));
        if (all && s.Pending > 0) facts.Add(("Pending approval", $"{Count(s.Pending)}, {AccountsSummary.Money(s.PendingAmount, s.Currency)}"));
        if (all && s.Rejected > 0) facts.Add(("Rejected", $"{Count(s.Rejected)}, {AccountsSummary.Money(s.RejectedAmount, s.Currency)}"));
        facts.Add(("Prepared by", $"{preparedBy}, {AccountsSummary.LocalNow(s.Timezone).ToString("d MMM yyyy, h:mm tt", CultureInfo.InvariantCulture)}"));
        foreach (var (label, value) in facts)
        {
            g.DrawString(label, type.Body, muted, new XPoint(Margin, y));
            g.DrawString(Fit(g, value, label == "Total payable" ? type.BodyStrong : type.Body, PageW - 2 * Margin - 110), label == "Total payable" ? type.BodyStrong : type.Body, ink, new XPoint(Margin + 110, y));
            y += 15;
        }
        y += 14;

        // Columns: date, number, expense, type, (status, in an export,) receipt, amount.
        const double xDate = Margin + 8, xStatus = Margin + 338, right = PageW - Margin - 8;
        double xNo = Margin + (all ? 70 : 78), xWhat = Margin + (all ? 104 : 118), xType = Margin + (all ? 246 : 300), xReceipt = Margin + (all ? 398 : 400);
        double wWhat = all ? 134 : 172, wType = all ? 86 : 92;
        var amber = new XSolidBrush(Amber);
        void Head()
        {
            g.DrawRectangle(new XSolidBrush(Wash), Margin, y, PageW - 2 * Margin, 20);
            var b = y + 13.5;
            g.DrawString("Date", type.LabelStrong, muted, new XPoint(xDate, b));
            g.DrawString("No.", type.LabelStrong, muted, new XPoint(xNo, b));
            g.DrawString("Expense", type.LabelStrong, muted, new XPoint(xWhat, b));
            g.DrawString("Type", type.LabelStrong, muted, new XPoint(xType, b));
            if (all) g.DrawString("Status", type.LabelStrong, muted, new XPoint(xStatus, b));
            g.DrawString("Receipt", type.LabelStrong, muted, new XPoint(xReceipt, b));
            g.DrawString("Amount", type.LabelStrong, muted, new XRect(right - 90, y, 90, 20), XStringFormats.CenterRight);
            y += 20;
        }
        void Break()
        {
            g.Dispose();
            g = XGraphics.FromPdfPage(NewPage(doc));
            y = Margin;
            Head();
        }

        var bottom = PageH - Margin - FootH;
        Head();
        foreach (var l in s.Lines)
        {
            var what = Wrap(g, l.Title, type.Body, wWhat, 2);
            // Under the title: the vendor, and for a claim that is not payable, who it is with or why it was sent back.
            var under = new[] { l.Vendor, all && !l.IsPayable ? l.Detail : null }.Where(x => !string.IsNullOrWhiteSpace(x)).Select(x => Fit(g, x!, type.Label, wWhat)).ToList();
            var kind = Wrap(g, l.Category, type.Body, wType, 2);
            var h = Math.Max(what.Count * 12 + under.Count * 11, kind.Count * 12) + 12;
            if (y + h > bottom) Break();
            var b = y + 15;
            g.DrawString(AccountsSummary.Day(l.SpentOn), type.Body, muted, new XPoint(xDate, b));
            g.DrawString($"#{l.ClaimNo}", type.Body, muted, new XPoint(xNo, b));
            for (var i = 0; i < what.Count; i++) g.DrawString(what[i], type.Body, ink, new XPoint(xWhat, b + i * 12));
            for (var i = 0; i < under.Count; i++) g.DrawString(under[i], type.Label, muted, new XPoint(xWhat, b + what.Count * 12 - 1 + i * 11));
            for (var i = 0; i < kind.Count; i++) g.DrawString(kind[i], type.Body, ink, new XPoint(xType, b + i * 12));
            if (all) g.DrawString(l.Word, type.Body, l.IsPayable ? ink : l.Status == "rejected" ? muted : amber, new XPoint(xStatus, b));
            if (l.IsAllowance) g.DrawString("NA", type.Body, muted, new XPoint(xReceipt + 6, b));
            else g.DrawString(l.ReceiptCount > 0 ? "Y" : "N", l.ReceiptCount > 0 ? type.Body : type.BodyStrong, l.ReceiptCount > 0 ? ink : new XSolidBrush(Amber), new XPoint(xReceipt + 10, b));
            g.DrawString(AccountsSummary.Money(l.Amount, s.Currency), type.Body, l.IsPayable ? ink : muted, new XRect(right - 110, y, 110, 22), XStringFormats.CenterRight);
            y += h;
            g.DrawLine(new XPen(Rule, 0.5), Margin, y, PageW - Margin, y);
        }
        if (y + (all ? 100 : 60) > bottom) Break();
        g.DrawLine(new XPen(Ink, 0.8), Margin, y, PageW - Margin, y);
        g.DrawString($"Total payable, {Count(s.Payable.Count)}{(all ? " approved" : "")}", type.BodyStrong, ink, new XPoint(xDate, y + 18));
        g.DrawString(AccountsSummary.Money(s.Total, s.Currency), type.Amount, ink, new XRect(right - 200, y, 200, 28), XStringFormats.CenterRight);
        y += all ? 34 : 42;
        if (all)
        {
            // What is listed above but not owed yet, or not owed at all.
            foreach (var (label, count, amount) in new[] { ("Pending approval", s.Pending, s.PendingAmount), ("Rejected", s.Rejected, s.RejectedAmount) })
            {
                if (count == 0) continue;
                g.DrawString($"{label}, {Count(count)}", type.Body, muted, new XPoint(xDate, y));
                g.DrawString(AccountsSummary.Money(amount, s.Currency), type.Body, muted, new XRect(right - 200, y - 10, 200, 14), XStringFormats.CenterRight);
                y += 15;
            }
            y += 8;
        }
        if (s.Pending > 0 && !all)
        {
            g.DrawString($"Not included: {(s.Pending == 1 ? "1 claim" : $"{s.Pending} claims")} still awaiting approval ({AccountsSummary.Money(s.PendingAmount, s.Currency)}).", type.Body, new XSolidBrush(Amber), new XPoint(Margin, y));
            y += 15;
        }
        var days = s.Lines.Count(l => l.IsAllowance);
        if (days < s.Lines.Count)
        {
            g.DrawString("Each claim follows on its own page, with its receipt below the details.", type.Body, muted, new XPoint(Margin, y));
            y += 15;
        }
        if (days > 0) g.DrawString("Daily allowance needs no receipt, so those days have no page of their own.", type.Body, muted, new XPoint(Margin, y));
        g.Dispose();
    }

    // ---- one page per receipt: the claim on top, the receipt under it ----

    /// <summary>Starts a page, writes the claim's details across the top, and hands the space below to <paramref name="below"/>.</summary>
    private static void ClaimPage(PdfDocument doc, AccountsSummary.Summary s, AccountsSummary.Line l, Styles type, string which, Action<XGraphics, XRect> below)
    {
        var ink = new XSolidBrush(Ink);
        var muted = new XSolidBrush(Muted);
        using var g = XGraphics.FromPdfPage(NewPage(doc));
        var width = PageW - 2 * Margin;
        var y = Margin + 8;

        g.DrawString($"CLAIM #{l.ClaimNo}", type.LabelStrong, muted, new XPoint(Margin, y));
        var amount = AccountsSummary.Money(l.Amount, s.Currency);
        var amountW = g.MeasureString(amount, type.Amount).Width;
        g.DrawString(amount, type.Amount, ink, new XRect(PageW - Margin - amountW, y - 6, amountW, 20), XStringFormats.TopRight);
        y += 22;
        foreach (var part in Wrap(g, l.Title, type.ClaimTitle, width - amountW - 24, 2))
        {
            g.DrawString(part, type.ClaimTitle, ink, new XPoint(Margin, y));
            y += 21;
        }
        y += 3;

        var facts = new List<(string Label, string Value)>
        {
            ("Date", AccountsSummary.Day(l.SpentOn)),
            ("Type", l.Category),
            ("Vendor", string.IsNullOrWhiteSpace(l.Vendor) ? "Not given" : l.Vendor!),
            ("Employee", string.IsNullOrWhiteSpace(s.Employee.EmployeeCode) ? s.Employee.FullName : $"{s.Employee.FullName} ({s.Employee.EmployeeCode})"),
            ("Amount", l.TaxAmount > 0 ? $"{amount}, of which tax {AccountsSummary.Money(l.TaxAmount, s.Currency)}" : amount),
        };
        var on = l.DecidedAt is { } at ? AccountsSummary.Local(at, s.Timezone).ToString("d MMM yyyy", CultureInfo.InvariantCulture) : null;
        if (l.IsPayable)
            facts.Add(("Approved", string.Join(", ", new[] { string.IsNullOrWhiteSpace(l.ApprovedBy) ? "automatically" : $"by {l.ApprovedBy}", on }.Where(x => x is not null))));
        else if (l.Status == "rejected")
            facts.Add(("Rejected", string.Join(", ", new[] { string.IsNullOrWhiteSpace(l.DecidedByName) ? null : $"by {l.DecidedByName}", on }.Where(x => x is not null))));
        else
            facts.Add(("Pending", l.Detail));
        // Two columns of label and value.
        var colW = width / 2;
        for (var i = 0; i < facts.Count; i++)
        {
            var x = Margin + (i % 2) * colW;
            g.DrawString(facts[i].Label, type.Label, muted, new XPoint(x, y));
            g.DrawString(Fit(g, facts[i].Value.Length > 0 ? facts[i].Value : "Yes", type.Body, colW - 64), type.Body, ink, new XPoint(x + 52, y));
            if (i % 2 == 1) y += 15;
        }
        if (facts.Count % 2 == 1) y += 15;
        if (l.Meal is not null)
        {
            g.DrawString("Meal", type.Label, muted, new XPoint(Margin, y));
            foreach (var part in Wrap(g, l.Meal, type.Body, width - 52, 2))
            {
                g.DrawString(part, type.Body, ink, new XPoint(Margin + 52, y));
                y += 12.5;
            }
            y += 2.5;
        }
        if (l.Status == "rejected" && !string.IsNullOrWhiteSpace(l.DecisionNote))
        {
            g.DrawString("Reason", type.Label, muted, new XPoint(Margin, y));
            foreach (var part in Wrap(g, Regex.Replace(l.DecisionNote!.Trim(), @"\s+", " "), type.Body, width - 52, 2))
            {
                g.DrawString(part, type.Body, ink, new XPoint(Margin + 52, y));
                y += 12.5;
            }
            y += 2.5;
        }
        if (!string.IsNullOrWhiteSpace(l.Notes))
        {
            g.DrawString("Notes", type.Label, muted, new XPoint(Margin, y));
            foreach (var part in Wrap(g, Regex.Replace(l.Notes!.Trim(), @"\s+", " "), type.Body, width - 52, 3))
            {
                g.DrawString(part, type.Body, ink, new XPoint(Margin + 52, y));
                y += 12.5;
            }
            y += 2.5;
        }
        y += 2;
        g.DrawLine(new XPen(Rule, 0.5), Margin, y, PageW - Margin, y);
        y += 16;
        g.DrawString(which.ToUpperInvariant(), type.LabelStrong, muted, new XPoint(Margin, y));
        y += 10;

        below(g, new XRect(Margin, y, width, PageH - Margin - FootH - y));
    }

    private void ImageReceipt(PdfDocument doc, AccountsSummary.Summary s, AccountsSummary.Line l, Styles type, string which, byte[] data, string contentType, Squeeze squeeze, List<IDisposable> keep)
    {
        var jpeg = Prepare(data, squeeze);
        if (jpeg is null)
        {
            log.LogWarning("A {Type} receipt on claim #{Claim} could not be read for the accounts PDF", contentType, l.ClaimNo);
            ClaimPage(doc, s, l, type, which, (g, area) => Placard(g, type, area, $"This receipt could not be placed here. Open claim #{l.ClaimNo} in SnapClaim to see it."));
            return;
        }
        var stream = new MemoryStream(jpeg);
        keep.Add(stream);
        var image = XImage.FromStream(stream);
        keep.Add(image);
        ClaimPage(doc, s, l, type, which, (g, area) =>
        {
            // Fill the space, but never blow a small picture up past about 100 pixels to the inch.
            var scale = Math.Min(Math.Min(area.Width / image.PixelWidth, area.Height / image.PixelHeight), 0.72);
            var w = image.PixelWidth * scale;
            var h = image.PixelHeight * scale;
            var box = new XRect(area.X + (area.Width - w) / 2, area.Y, w, h);
            g.DrawImage(image, box);
            g.DrawRectangle(new XPen(Rule, 0.5), box);
        });
    }

    /// <summary>A receipt that is itself a PDF: each of its pages goes under the claim's details, one per page.</summary>
    private void PdfReceipt(PdfDocument doc, AccountsSummary.Summary s, AccountsSummary.Line l, Styles type, string which, byte[] data, bool place, List<IDisposable> keep)
    {
        const int most = 12;
        XPdfForm? form = null;
        var pages = 0;
        if (place)
        {
            try
            {
                var stream = new MemoryStream(data);
                keep.Add(stream);
                form = XPdfForm.FromStream(stream);
                keep.Add(form);
                pages = form.PageCount;
            }
            catch (Exception ex)
            {
                log.LogWarning(ex, "A PDF receipt on claim #{Claim} could not be opened for the accounts PDF", l.ClaimNo);
                form = null;
            }
        }
        if (form is null || pages == 0)
        {
            ClaimPage(doc, s, l, type, which, (g, area) => Placard(g, type, area, $"This receipt is a PDF that could not be placed here. Open claim #{l.ClaimNo} in SnapClaim to see it."));
            return;
        }
        for (var p = 1; p <= Math.Min(pages, most); p++)
        {
            var number = p;
            var label = pages == 1 ? which : $"{which}, page {p} of {pages}";
            ClaimPage(doc, s, l, type, label, (g, area) =>
            {
                form.PageNumber = number;
                var scale = Math.Min(Math.Min(area.Width / form.PointWidth, area.Height / form.PointHeight), 1);
                var w = form.PointWidth * scale;
                var h = form.PointHeight * scale;
                var box = new XRect(area.X + (area.Width - w) / 2, area.Y, w, h);
                g.DrawImage(form, box);
                g.DrawRectangle(new XPen(Rule, 0.5), box);
                if (number == most && pages > most)
                    g.DrawString($"The receipt has {pages - most} more page(s); open claim #{l.ClaimNo} in SnapClaim for the rest.", type.Label, new XSolidBrush(Amber), new XPoint(area.X, box.Bottom + 12));
            });
        }
    }

    private static void Placard(XGraphics g, Styles type, XRect area, string message)
    {
        var box = new XRect(area.X, area.Y, area.Width, 96);
        g.DrawRectangle(new XSolidBrush(Wash), box);
        g.DrawString(message, type.Body, new XSolidBrush(Muted), box, XStringFormats.Center);
    }

    // ---- receipt images ----

    /// <summary>
    /// Any picture a receipt can be (JPEG, PNG, WebP, GIF), turned the right way
    /// up, on white, no larger than it needs to be to read, as a JPEG. Null if it
    /// cannot be decoded.
    /// </summary>
    private static byte[]? Prepare(byte[] data, Squeeze squeeze)
    {
        try
        {
            using var codec = SKCodec.Create(new SKMemoryStream(data));
            if (codec is null) return null;
            using var bitmap = SKBitmap.Decode(codec);
            if (bitmap is null || bitmap.Width == 0 || bitmap.Height == 0) return null;
            int sw = bitmap.Width, sh = bitmap.Height;
            // Phone cameras store the picture sideways and say so in the file; apply it.
            var turn = codec.EncodedOrigin switch
            {
                SKEncodedOrigin.TopRight => new SKMatrix(-1, 0, sw, 0, 1, 0, 0, 0, 1),
                SKEncodedOrigin.BottomRight => new SKMatrix(-1, 0, sw, 0, -1, sh, 0, 0, 1),
                SKEncodedOrigin.BottomLeft => new SKMatrix(1, 0, 0, 0, -1, sh, 0, 0, 1),
                SKEncodedOrigin.LeftTop => new SKMatrix(0, 1, 0, 1, 0, 0, 0, 0, 1),
                SKEncodedOrigin.RightTop => new SKMatrix(0, -1, sh, 1, 0, 0, 0, 0, 1),
                SKEncodedOrigin.RightBottom => new SKMatrix(0, -1, sh, -1, 0, sw, 0, 0, 1),
                SKEncodedOrigin.LeftBottom => new SKMatrix(0, 1, 0, -1, 0, sw, 0, 0, 1),
                _ => SKMatrix.Identity,
            };
            var sideways = codec.EncodedOrigin is SKEncodedOrigin.LeftTop or SKEncodedOrigin.RightTop or SKEncodedOrigin.RightBottom or SKEncodedOrigin.LeftBottom;
            int ow = sideways ? sh : sw, oh = sideways ? sw : sh;
            var scale = Math.Min(1f, squeeze.MaxSide / (float)Math.Max(ow, oh));
            int tw = Math.Max(1, (int)Math.Round(ow * scale)), th = Math.Max(1, (int)Math.Round(oh * scale));

            using var surface = SKSurface.Create(new SKImageInfo(tw, th, SKColorType.Rgba8888, SKAlphaType.Opaque));
            if (surface is null) return null;
            var canvas = surface.Canvas;
            canvas.Clear(SKColors.White);
            canvas.Scale(scale);
            canvas.Concat(in turn);
            using var source = SKImage.FromBitmap(bitmap);
            canvas.DrawImage(source, 0, 0, new SKSamplingOptions(SKFilterMode.Linear, SKMipmapMode.Linear));
            using var shot = surface.Snapshot();
            using var encoded = shot.Encode(SKEncodedImageFormat.Jpeg, squeeze.Quality);
            return encoded?.ToArray();
        }
        catch
        {
            return null;
        }
    }

    // ---- text ----

    /// <summary>One line, cut with an ellipsis if it is wider than <paramref name="width"/>.</summary>
    private static string Fit(XGraphics g, string text, XFont font, double width)
    {
        text = Clean(text);
        if (g.MeasureString(text, font).Width <= width) return text;
        while (text.Length > 1 && g.MeasureString(text + "…", font).Width > width) text = text[..^1];
        return text.TrimEnd() + "…";
    }

    /// <summary>Breaks text into lines no wider than <paramref name="width"/>, at most <paramref name="most"/> of them.</summary>
    private static List<string> Wrap(XGraphics g, string text, XFont font, double width, int most)
    {
        var lines = new List<string>();
        var line = "";
        foreach (var word in Clean(text).Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            var next = line.Length == 0 ? word : line + " " + word;
            if (line.Length == 0 || g.MeasureString(next, font).Width <= width) { line = next; continue; }
            lines.Add(line);
            line = word;
        }
        if (line.Length > 0) lines.Add(line);
        if (lines.Count == 0) lines.Add("");
        if (lines.Count > most)
        {
            lines[most - 1] = lines[most - 1] + " " + string.Join(" ", lines.Skip(most));
            lines.RemoveRange(most, lines.Count - most);
        }
        for (var i = 0; i < lines.Count; i++) lines[i] = Fit(g, lines[i], font, width);
        return lines;
    }

    private static string Clean(string text) => Regex.Replace(text, @"[\r\n\t]+", " ").Trim();

    // ---- fonts: carried inside the assembly, because the container has none ----

    private sealed class Faces : IFontResolver
    {
        public const string Sans = "SnapClaim Sans";
        public const string Serif = "SnapClaim Serif";
        private static readonly object Gate = new();
        private static bool set;

        public static void Use()
        {
            lock (Gate)
            {
                if (set) return;
                GlobalFontSettings.FontResolver ??= new Faces();
                set = true;
            }
        }

        public FontResolverInfo? ResolveTypeface(string familyName, bool bold, bool italic)
            => new(familyName == Serif ? "Fraunces-Regular" : bold ? "Inter-SemiBold" : "Inter-Regular");

        public byte[]? GetFont(string faceName)
        {
            var assembly = Assembly.GetExecutingAssembly();
            var name = assembly.GetManifestResourceNames().FirstOrDefault(n => n.EndsWith($".{faceName}.ttf", StringComparison.Ordinal));
            if (name is null) return null;
            using var stream = assembly.GetManifestResourceStream(name)!;
            using var ms = new MemoryStream();
            stream.CopyTo(ms);
            return ms.ToArray();
        }
    }
}

using System.Globalization;
using System.Text.RegularExpressions;

namespace SnapClaim.Api.Services;

/// <summary>
/// Turns OCR lines into the claim fields. Receipts are not uniform, so this is
/// a set of ranked rules rather than a grammar: the grand total is the amount
/// on the strongest "total"-like line, the date is the first plausible date
/// (day first, as Indian receipts print it), the vendor is the biggest line
/// near the top that is not boilerplate, and the category comes from keywords.
/// The output keeps the shape the app already knows.
/// </summary>
public static partial class ReceiptParser
{
    public sealed record Item(string Description, decimal? Quantity, decimal? UnitPrice, decimal? Amount);
    public sealed record Extraction(
        bool IsReceipt, string? Vendor, string? SpentOn, string? Currency, decimal? Total, decimal? Tax,
        string? Category, string? InvoiceNo, List<Item> Lines, string Confidence, string? Notes);

    // "Rs.819.00" must yield 819.00: a dot only glues digits when a digit sits on both sides of it.
    [GeneratedRegex(@"(?<!\d)(?<!\d\.)(\d{1,3}(?:,\d{2,3})+|\d+)(?:\.(\d{1,2}))?(?!\d)(?!\.\d)")]
    private static partial Regex Number();
    [GeneratedRegex(@"\S*/\S*|\b\d{1,2}:\d{2}(?::\d{2})?\b")]
    private static partial Regex NotMoney();
    [GeneratedRegex(@"\d+(?:\.\d+)?\s*%")]
    private static partial Regex Percent();
    // No trailing boundary: the recogniser often glues the time on, as in "2026-11-0309:31:58".
    [GeneratedRegex(@"(?<!\d)(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{4}|\d{2})")]
    private static partial Regex NumericDate();
    [GeneratedRegex(@"(?<!\d)(\d{4})-(\d{2})-(\d{2})")]
    private static partial Regex IsoDate();
    [GeneratedRegex(@"bi[l1i]{1,2}\s*no", RegexOptions.IgnoreCase)]
    private static partial Regex BillNoTypo();
    // "3 Nov 2026", "03-Nov-26" and "03/Nov/2026" alike.
    [GeneratedRegex(@"\b(\d{1,2})(?:st|nd|rd|th)?[\s\-\/.]+([A-Za-z]{3,9})\.?[\s\-\/.,]+(\d{4}|\d{2})\b")]
    private static partial Regex DayMonthName();
    [GeneratedRegex(@"\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b")]
    private static partial Regex MonthNameDay();
    // "CM No." is a cash memo number; it counts only with its "No", since "cm" alone is a length.
    [GeneratedRegex(@"\b(?:invoice|inv|bill|receipt|order|txn|transaction|ref|memo|voucher|cm(?=\s*no))\s*(?:no|num|number|#|id)?[\s.:#\-]*([A-Za-z0-9][A-Za-z0-9\-\/]{2,})", RegexOptions.IgnoreCase)]
    private static partial Regex InvoiceNo();
    [GeneratedRegex(@"\b[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]{3}\b")]
    private static partial Regex Gstin();
    [GeneratedRegex(@"\s{2,}")]
    private static partial Regex Gaps();
    [GeneratedRegex(@"^\s*(\d+(?:\.\d+)?)\s*[xX×*]\s*")]
    private static partial Regex LeadingQty();
    /// <summary>A figure printed as money: with two decimals.</summary>
    [GeneratedRegex(@"(?<![\d.,])[\d,]*\d\.\d{2}(?!\d)")]
    private static partial Regex Price();
    /// <summary>A quantity as supermarkets print it: "1.000".</summary>
    [GeneratedRegex(@"(?<![\d.])(\d{1,4})\.000(?!\d)")]
    private static partial Regex Qty3();
    /// <summary>A tax rate printed beside or between items, such as "GST 5.00%" or "CGST @2.5%".</summary>
    [GeneratedRegex(@"\b[csiu]?t?gst\s*@?\s*\d+(?:\.\d+)?\s*%", RegexOptions.IgnoreCase)]
    private static partial Regex TaxRate();
    /// <summary>Who a payment went to, on a payment app's screen.</summary>
    [GeneratedRegex(@"^(?:paid to|sent to|transferred to|to|payee|beneficiary|merchant)\b[\s:\-]*(.+)$", RegexOptions.IgnoreCase)]
    private static partial Regex PaidTo();
    [GeneratedRegex(@"^[A-Za-z][A-Za-z .&']{3,40}$")]
    private static partial Regex PersonOrFirm();

    // Strongest first. A line matching an earlier pattern wins over a later one.
    private static readonly string[] TotalKeys =
        ["grand total", "net amount", "net payable", "amount payable", "total payable", "net total", "total amount", "amount paid", "bill amount", "balance due", "amount due", "total due", "payable", "total", "paid", "amount"];
    private static readonly string[] NotTotal = ["sub total", "subtotal", "sub-total", "total qty", "total items", "total quantity", "saving", "discount", "tax", "gst", "vat", "cess", "round", "tip", "change", "tender", "cash", "card", "upi"];
    private static readonly string[] TaxKeys = ["cgst", "sgst", "igst", "utgst", "vat", "service tax", "service charge", "gst", "tax"];
    private static readonly string[] Boilerplate =
    [
        "tax invoice", "invoice", "receipt", "bill", "cash memo", "retail", "original", "duplicate", "customer copy", "welcome", "thank", "gstin", "gst no", "fssai", "pan ", "tin ", "cin:", "cin ", "sac:", "phone", "ph:", "ph.", "tel", "mob", "www.", ".com", "date", "time", "table", "cashier", "counter", "order", "token", "kot", "covers", "guests", "pax", "qty", "type:", "powered by",
    ];
    private static readonly string[] TaxComponents = ["cgst", "sgst", "igst", "utgst"];
    /// <summary>Where the list of items ends and the sums begin.</summary>
    private static readonly string[] Summary = ["sub total", "subtotal", "sub-total", "total", "gross", "net payable", "net amount", "bill amount", "amount payable", "round off", "roundoff", "items:"];
    /// <summary>The words a table of items is headed with.</summary>
    private static readonly string[] HeaderWords = ["item", "particular", "description", "article", "qty", "quantity", "rate", "price", "amount", "amt", "hsn", "mrp", "disc"];
    /// <summary>A payment app's screen rather than a shop's bill.</summary>
    private static readonly string[] PaymentScreen = ["debited", "paid to", "payment successful", "paid successfully", "transaction successful", "transaction id", "upi ref", "utr", "sent to", "money sent", "paid securely"];
    /// <summary>What such a screen says about itself, which is never who was paid.</summary>
    private static readonly string[] PaymentWords = ["debited", "credited", "success", "payment", "paid", "transaction", "status", "remarks", "amount", "from", "upi", "neft", "imps", "rtgs", "bank", "overdraft", "savings", "account"];
    /// <summary>Lines carrying a registration's date (GST, FSSAI, a licence), not the bill's.</summary>
    private static readonly string[] Registrations = ["gst", "fssai", "lic", "cin"];

    private static readonly (string code, string[] words)[] CategoryWords =
    [
        ("fuel", ["petrol", "diesel", "fuel", "indian oil", "indianoil", "iocl", "bharat petroleum", "bpcl", "hpcl", "hp petrol", "nayara", "shell", "litre", "ltr", "cng", "filling station", "pump"]),
        ("accommodation", ["room", "check-in", "check in", "check-out", "check out", "night", "lodging", "stay", "tariff", "oyo", "marriott", "taj ", "hyatt", "radisson", "lemon tree", "treebo", "fabhotel", "guest house", "resort", "accommodation"]),
        ("travel", ["uber", "ola ", "rapido", "taxi", "cab", "auto", "irctc", "railway", "train", "pnr", "flight", "airline", "indigo", "air india", "vistara", "spicejet", "akasa", "redbus", "bus ", "toll", "parking", "metro", "fare", "ticket", "boarding", "travel"]),
        ("meals", ["restaurant", "cafe", "café", "coffee", "food", "swiggy", "zomato", "kitchen", "dhaba", "pizza", "burger", "biryani", "thali", "dosa", "meal", "lunch", "dinner", "breakfast", "snack", "bakery", "juice", "tea ", "chai", "bistro", "eatery", "canteen", "bar ", "brew", "paratha", "pakora", "paneer", "chicken", "roti", "naan", "curry"]),
        ("communication", ["airtel", "jio", "vodafone", "vi ", "bsnl", "recharge", "broadband", "postpaid", "prepaid", "data plan", "mobile bill", "telecom", "internet"]),
        ("software", ["subscription", "license", "licence", "saas", "google workspace", "google cloud", "microsoft", "adobe", "aws", "amazon web services", "cloud", "domain", "hosting", "github", "zoom", "slack", "notion", "figma", "openai", "software"]),
        ("supplies", ["stationery", "stationary", "paper", "pen ", "pens", "cartridge", "toner", "printer", "amazon", "flipkart", "office", "supplies", "notebook", "folder", "stapler", "marker"]),
        ("client", ["banquet", "entertainment", "client", "gift", "hamper", "bouquet"]),
    ];

    public static Extraction Parse(IReadOnlyList<ReceiptExtractor.OcrLine> raw, int height, IReadOnlyList<(string code, string name)> categories, string companyCurrency)
    {
        var lines = raw.Select(l => new Line(Gaps().Replace(l.Text.Trim(), "  "), l.Score, l.Box, l.Size)).Where(l => l.Text.Length > 0).ToList();
        var text = string.Join("\n", lines.Select(l => l.Text));
        var lower = text.ToLowerInvariant();
        var notes = new List<string>();

        var (total, totalIndex) = FindTotal(lines);
        var tax = FindTax(lines, totalIndex);
        var date = FindDate(lines);
        var vendor = PaymentScreen.Any(lower.Contains) ? FindPayee(lines) ?? FindVendor(lines, height, PaymentWords) : FindVendor(lines, height, []);
        var invoice = FindInvoice(lines);
        var currency = FindCurrency(lower, companyCurrency);
        var category = GuessCategory(lower, categories);
        var items = totalIndex is { } ti ? FindItems(lines, ti, total) : [];

        var amounts = lines.Sum(l => Number().Matches(l.Text).Count);
        var isReceipt = lines.Count >= 3 && (total is not null || date is not null || amounts >= 2);
        if (!isReceipt)
            return new(false, null, null, null, null, null, null, null, [], "low", lines.Count == 0 ? "No printed text was found in the image." : "This does not look like a bill: no amounts or date were found.");

        if (total is null) notes.Add("the total");
        if (date is null) notes.Add("the date");
        if (vendor is null) notes.Add("the vendor");
        var meanScore = lines.Count == 0 ? 0 : lines.Average(l => l.Score);
        var confidence = notes.Count == 0 && meanScore >= 0.9 ? "high" : total is not null ? "medium" : "low";
        var note = notes.Count == 0
            ? (meanScore < 0.85 ? "Some text was hard to read; check the figures." : null)
            : $"Could not read {Join(notes)}; fill that in by hand.";

        return new(true, vendor, date, currency, total, tax ?? (total is null ? null : 0m), category, invoice, items, confidence, note);
    }

    private sealed record Line(string Text, double Score, double[][] Box, double? Size = null)
    {
        public string Lower { get; } = Text.ToLowerInvariant();
        /// <summary>Lower-cased with spaces removed: the recogniser often prints "GRANDTOTAL" for large bold text.</summary>
        public string Squashed { get; } = Text.ToLowerInvariant().Replace(" ", "");
        public double Top => Box.Min(p => p[1]);
        /// <summary>How tall the print is: the service's own measure when it gives one, since the box of a tilted row is taller than its letters.</summary>
        public double Height => Size is > 0 ? Size.Value : Box.Max(p => p[1]) - Top;
        public bool Has(string key) => Squashed.Contains(key.Replace(" ", ""));
        public bool HasAny(IEnumerable<string> keys) => keys.Any(Has);
    }

    private static string Join(List<string> parts) => parts.Count switch
    {
        1 => parts[0],
        2 => $"{parts[0]} and {parts[1]}",
        _ => string.Join(", ", parts.Take(parts.Count - 1)) + " and " + parts[^1],
    };

    /// <summary>Amounts on a line, ignoring percentages and GSTIN-like runs. Last one is usually the money column.</summary>
    private static List<decimal> Amounts(string text)
    {
        // Drop what is never money: GSTINs, percentages, dates, times and slash-joined codes such as CCD/2026/0142.
        var cleaned = NumericDate().Replace(NotMoney().Replace(Percent().Replace(Gstin().Replace(text, " "), " "), " "), " ");
        var list = new List<decimal>();
        foreach (Match m in Number().Matches(cleaned))
        {
            var s = m.Groups[1].Value.Replace(",", "") + (m.Groups[2].Success ? "." + m.Groups[2].Value : "");
            if (decimal.TryParse(s, NumberStyles.Number, CultureInfo.InvariantCulture, out var v) && v < 10_000_000m) list.Add(v);
        }
        return list;
    }

    private static (decimal? total, int? index) FindTotal(List<Line> lines)
    {
        decimal? best = null;
        int? bestIndex = null;
        var bestRank = int.MaxValue;
        for (var i = 0; i < lines.Count; i++)
        {
            var l = lines[i];
            if (l.HasAny(NotTotal) && !l.Has("grand total") && !l.Has("net")) continue;
            var rank = Array.FindIndex(TotalKeys, l.Has);
            if (rank < 0) continue;
            var amounts = Amounts(l.Text);
            // "TOTAL" alone with the figure on the next line is common on thermal prints.
            if (amounts.Count == 0 && i + 1 < lines.Count && Letters(lines[i + 1].Text) == 0) amounts = Amounts(lines[i + 1].Text);
            if (amounts.Count == 0) continue;
            var amount = amounts[^1];
            if (amount <= 0) continue;
            // A stronger keyword wins; among equals the larger figure (grand total ≥ subtotal).
            if (rank < bestRank || (rank == bestRank && amount > best))
            {
                best = amount;
                bestRank = rank;
                bestIndex = i;
            }
        }
        if (best is not null) return (best, bestIndex);
        // No keyword: the largest figure printed with paise is the best guess.
        var candidates = lines.SelectMany((l, i) => Amounts(l.Text).Where(a => a != Math.Floor(a) || a >= 10).Select(a => (a, i))).ToList();
        if (candidates.Count == 0) return (null, null);
        var top = candidates.MaxBy(c => c.a);
        return (top.a, top.i);
    }

    private static decimal? FindTax(List<Line> lines, int? totalIndex)
    {
        // The taxes that make up the total are printed above it. Below it many bills repeat them
        // in a summary table, which must not be counted again; so look above first, and at the
        // whole bill only if nothing is found there.
        return (totalIndex is { } ti ? TaxIn(lines.Take(ti)) : null) ?? TaxIn(lines);
    }

    private static decimal? TaxIn(IEnumerable<Line> lines)
    {
        // A printed "total tax" wins. Otherwise GST is its CGST/SGST/IGST parts when they are
        // printed (the "GST 5%" line above them is their sum, not a tax of its own), plus any
        // tax that is not GST at all: VAT on drinks, a service charge, a cess.
        decimal? totalTax = null;
        var parts = new List<decimal>();
        var gst = new List<decimal>();
        var others = new List<decimal>();
        foreach (var l in lines)
        {
            if (l.Has("gstin") || l.Has("gst no") || l.Has("gst #") || l.Has("gst number") || l.Has("vat no") || l.Has("tin no") || l.Has("taxable") || l.Has("incl")) continue;
            if (!l.HasAny(TaxKeys)) continue;
            var amounts = Amounts(l.Text);
            if (amounts.Count == 0) continue;
            var amount = amounts[^1];
            if (l.Has("total tax") || l.Has("total gst") || l.Has("tax total") || l.Has("gst total")) totalTax = amount;
            else if (l.HasAny(TaxComponents)) parts.Add(amount);
            else if (l.Has("gst")) gst.Add(amount);
            else others.Add(amount);
        }
        if (totalTax is not null) return totalTax;
        if (parts.Count + gst.Count + others.Count == 0) return null;
        return others.Sum() + (parts.Count > 0 ? parts.Sum() : gst.Sum());
    }

    private static string? FindDate(List<Line> lines)
    {
        // Lines that say "date" first, then anything else, top to bottom. Never a line about a
        // registration: "GST: 06AAICA... Dt: 01 Jul 2017" is when the shop registered, not when it sold.
        var usable = lines.Where(l => !l.HasAny(Registrations) || l.Has("bill") || l.Has("invoice")).ToList();
        foreach (var l in usable.Where(l => l.Has("date") || l.Has("dt.") || l.Has("dt:")).Concat(usable))
            if (DateIn(l.Text) is { } d) return d;
        return null;
    }

    private static string? DateIn(string text)
    {
        var today = DateOnly.FromDateTime(DateTime.UtcNow.AddHours(5.5));
        foreach (Match m in IsoDate().Matches(text))
            if (Valid(int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value), int.Parse(m.Groups[3].Value), today) is { } d) return d;
        foreach (Match m in NumericDate().Matches(text))
        {
            var a = int.Parse(m.Groups[1].Value);
            var b = int.Parse(m.Groups[2].Value);
            var y = Year(m.Groups[3].Value);
            // Day first as printed in India; fall back to month first when the day slot cannot be a month.
            if (Valid(y, b, a, today) is { } dmy) return dmy;
            if (Valid(y, a, b, today) is { } mdy) return mdy;
        }
        foreach (Match m in DayMonthName().Matches(text))
            if (MonthOf(m.Groups[2].Value) is { } mo && Valid(Year(m.Groups[3].Value), mo, int.Parse(m.Groups[1].Value), today) is { } d) return d;
        foreach (Match m in MonthNameDay().Matches(text))
            if (MonthOf(m.Groups[1].Value) is { } mo && Valid(int.Parse(m.Groups[3].Value), mo, int.Parse(m.Groups[2].Value), today) is { } d) return d;
        return null;
    }

    private static int Year(string s) => s.Length == 2 ? 2000 + int.Parse(s) : int.Parse(s);

    private static int? MonthOf(string name)
    {
        var n = name.ToLowerInvariant();
        string[] months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
        var i = Array.FindIndex(months, m => n.StartsWith(m));
        if (i < 0 || (n.Length > 3 && !CultureInfo.InvariantCulture.DateTimeFormat.GetMonthName(i + 1).StartsWith(n, StringComparison.OrdinalIgnoreCase) && n != "sept")) return null;
        return i + 1;
    }

    private static string? Valid(int y, int m, int d, DateOnly today)
    {
        if (m is < 1 or > 12 || d < 1 || d > DateTime.DaysInMonth(Math.Clamp(y, 1, 9999), m)) return null;
        var date = new DateOnly(y, m, d);
        if (date > today.AddDays(1) || date < today.AddYears(-3)) return null;
        return date.ToString("yyyy-MM-dd");
    }

    private static int Letters(string s) => s.Count(char.IsLetter);

    private static string? FindVendor(List<Line> lines, int height, string[] alsoNot)
    {
        // The name is printed at the top, usually bigger than the rest.
        var top = lines.Where(l => height <= 0 || l.Top < height * 0.35).Take(8)
            .Where(l => Letters(l.Text) >= 3 && Letters(l.Text) > l.Text.Count(char.IsDigit) && !l.HasAny(Boilerplate) && !l.HasAny(alsoNot) && !Gstin().IsMatch(l.Text) && DateIn(l.Text) is null)
            .ToList();
        if (top.Count == 0) return null;
        var tallest = top.MaxBy(l => l.Height)!;
        var first = top[0];
        // Prefer the first line unless something clearly larger follows within the next few lines.
        var pick = tallest.Height > first.Height * 1.3 ? tallest : first;
        return Name(pick.Text.Split("  ")[0]);
    }

    /// <summary>A name as it should read on a claim: trimmed of rules and dots, and not shouted.</summary>
    private static string? Name(string raw)
    {
        var name = raw.Trim(' ', '*', '-', '_', '=', ':', '|', '.', ',');
        return name.Length < 2 ? null : (name.ToUpperInvariant() == name ? CultureInfo.InvariantCulture.TextInfo.ToTitleCase(name.ToLowerInvariant()) : name);
    }

    /// <summary>
    /// On a payment app's screen, who the money went to: the name after "Paid to"
    /// or "To", or a person's or firm's name inside a remark such as
    /// "NEFT KKBK.../ANIL PATHAK/BANK".
    /// </summary>
    private static string? FindPayee(List<Line> lines)
    {
        foreach (var l in lines)
        {
            var m = PaidTo().Match(l.Text);
            if (!m.Success) continue;
            var who = m.Groups[1].Value.Split("  ")[0];
            if (Letters(who) >= 3 && Letters(who) > who.Count(char.IsDigit)) return Name(who);
        }
        foreach (var l in lines.Where(l => l.Text.Contains('/')))
            foreach (var piece in l.Text.Split('/', StringSplitOptions.TrimEntries))
                if (piece.Contains(' ') && PersonOrFirm().IsMatch(piece) && !PaymentWords.Any(w => piece.Contains(w, StringComparison.OrdinalIgnoreCase)))
                    return Name(piece);
        return null;
    }

    private static string? FindInvoice(List<Line> lines)
    {
        foreach (var l in lines)
        {
            if (l.Has("gstin")) continue;
            var m = InvoiceNo().Match(BillNoTypo().Replace(l.Text.Replace("InvoiceNo", "Invoice No"), "Bill No"));
            if (!m.Success) continue;
            var v = m.Groups[1].Value.Trim('-', '/', '.');
            if (v.Length >= 3 && v.Any(char.IsDigit) && DateIn(v) is null) return v;
        }
        return null;
    }

    private static string FindCurrency(string lower, string fallback)
    {
        if (lower.Contains('₹') || lower.Contains("rs.") || lower.Contains("rs ") || lower.Contains("inr") || lower.Contains("rupee")) return "INR";
        if (lower.Contains("usd") || lower.Contains("us$")) return "USD";
        if (lower.Contains("aed") || lower.Contains("dirham")) return "AED";
        if (lower.Contains("eur") || lower.Contains('€')) return "EUR";
        if (lower.Contains("gbp") || lower.Contains('£')) return "GBP";
        if (lower.Contains("sgd")) return "SGD";
        if (lower.Contains('$')) return "USD";
        return fallback;
    }

    private static string? GuessCategory(string lower, IReadOnlyList<(string code, string name)> categories)
    {
        var known = categories.Select(c => c.code).ToHashSet();
        string? best = null;
        var bestScore = 0;
        foreach (var (code, words) in CategoryWords)
        {
            if (!known.Contains(code)) continue;
            var score = words.Sum(w => lower.Contains(w) ? (w.Length >= 6 ? 2 : 1) : 0);
            if (score > bestScore)
            {
                best = code;
                bestScore = score;
            }
        }
        return best;
    }

    /// <summary>
    /// The items bought: the rows between the table's heading ("Item  Qty  Rate
    /// Amount") and the first sum under it. A row is an item with its amount on
    /// the same line, or, as supermarkets print it, a name followed by rows of
    /// figures (code, quantity, then price, discount and net amount).
    /// </summary>
    private static List<Item> FindItems(List<Line> lines, int totalIndex, decimal? total)
    {
        var items = new List<Item>();
        // The heading may run over two or three rows; the items start under the last of them.
        var start = -1;
        for (var i = totalIndex - 1; i >= 0 && start < 0; i--)
            if (IsHeading(lines[i], 2))
            {
                start = i + 1;
                while (start < totalIndex && IsHeading(lines[start], 1)) start++;
            }
        var headed = start >= 0;
        if (!headed)
        {
            // No heading: start at the first row that names something and prices it, at most 25 rows up.
            start = Enumerable.Range(Math.Max(0, totalIndex - 25), Math.Min(25, totalIndex)).Cast<int?>()
                .FirstOrDefault(i => Letters(lines[i!.Value].Text) >= 3 && Price().IsMatch(lines[i.Value].Text) && !lines[i.Value].HasAny(Boilerplate)) ?? totalIndex;
        }

        for (var i = start; i < totalIndex && items.Count < 30; i++)
        {
            var l = lines[i];
            // The sums begin: a subtotal, a total, a tax, or a bare "Amount: 1,308.00".
            var label = new string(l.Lower.Where(char.IsLetter).ToArray());
            if (l.HasAny(Summary) || l.HasAny(TaxComponents) || label == "amount")
            {
                if (items.Count > 0) break;
                continue;
            }
            // A tax rate printed beside an item ("... CUP  GST 5.00%") is not part of its name.
            var text = Gaps().Replace(TaxRate().Replace(l.Text, " ").Trim(), "  ");
            if (Letters(text) < 3) continue;
            var plain = new Line(text, l.Score, l.Box);
            if (plain.HasAny(TaxKeys) || plain.HasAny(NotTotal) || (!headed && plain.HasAny(Boilerplate))) continue;

            if (!Price().IsMatch(text))
            {
                // A name with its figures on the rows beneath it.
                var rows = new List<string>();
                for (var j = i + 1; j < totalIndex && rows.Count < 3 && Letters(lines[j].Text) == 0; j++) rows.Add(lines[j].Text);
                var priced = rows.LastOrDefault(r => Price().IsMatch(r));
                if (priced is not null)
                {
                    var figures = Amounts(priced);
                    var net = figures[^1];
                    if (net > 0 && (total is not { } most || net <= most))
                    {
                        var count = Qty3().Match(string.Join(" ", rows));
                        decimal? howMany = count.Success ? decimal.Parse(count.Groups[1].Value, CultureInfo.InvariantCulture) : null;
                        items.Add(new(text.Length > 60 ? text[..60] : text, howMany, figures.Count >= 2 ? figures[0] : null, net));
                    }
                    i += rows.Count;
                    continue;
                }
            }

            var amounts = Amounts(text);
            if (amounts.Count == 0) continue;
            var amount = amounts[^1];
            if (amount <= 0 || (total is { } t && amount > t)) continue;
            // A bare small whole number with no paise is a count (covers, table), not money.
            if (amounts.Count == 1 && amount == Math.Floor(amount) && amount < 10) continue;
            var desc = text;
            decimal? qty = null;
            decimal? unit = null;
            var q = LeadingQty().Match(desc);
            if (q.Success)
            {
                // "2 x Coffee  150.00  300.00"
                qty = decimal.Parse(q.Groups[1].Value, CultureInfo.InvariantCulture);
                desc = desc[q.Length..];
                if (amounts.Count >= 2 && Math.Abs(amounts[^2] * qty.Value - amount) < 0.05m) unit = amounts[^2];
            }
            else if (amounts.Count >= 3 && Math.Abs(amounts[^3] * amounts[^2] - amount) < 0.05m)
            {
                // "Masala Tea  2  50.00  100.00": quantity, rate, amount.
                qty = amounts[^3];
                unit = amounts[^2];
            }
            else if (amounts.Count >= 2 && amounts[^2] is var mid && mid == Math.Floor(mid) && mid is >= 1 and <= 100 && mid <= amount)
                // "TEA  2  140.00": a small whole number just before the amount is the quantity.
                qty = mid;
            if (qty is { } n && n > 0 && unit is null && (amount / n) is var each && each == Math.Round(each, 2)) unit = each;
            // Drop the figures from the description: keep the words.
            desc = Gaps().Replace(Number().Replace(desc, " ").Trim(), " ").Trim(' ', '-', ':', '.', '|');
            if (desc.Length < 2) continue;
            items.Add(new(desc.Length > 60 ? desc[..60] : desc, qty, unit, amount));
        }
        return items;
    }

    /// <summary>A row of a table's heading: words such as Item, Qty, Rate and Amount, and no figures.</summary>
    private static bool IsHeading(Line l, int atLeast)
        => !l.Text.Any(char.IsDigit) && HeaderWords.Count(w => l.Lower.Contains(w)) >= atLeast;
}

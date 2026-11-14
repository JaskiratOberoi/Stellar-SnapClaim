using System.Text;

namespace SnapClaim.Api;

/// <summary>
/// Every runtime setting, read once from SNAPCLAIM_* environment variables.
/// Validated at startup so a half-configured deployment fails the deploy
/// rather than the first request.
/// </summary>
public sealed class SnapClaimOptions
{
    public required string DbConnection { get; init; }
    public required byte[] JwtKey { get; init; }
    public required string JwtIssuer { get; init; }
    public int AccessTokenMinutes { get; init; } = 30;
    public int RefreshTokenDays { get; init; } = 30;
    public string[] CorsOrigins { get; init; } = [];
    public string SqlDir { get; init; } = "";
    public string SeedDir { get; init; } = "";
    public bool SeedDev { get; init; }
    public string BootstrapAdminEmail { get; init; } = "admin@snapclaim.local";
    public string BootstrapAdminPassword { get; init; } = "ChangeMe123!";
    public string BootstrapCompanyName { get; init; } = "My Company";
    /// <summary>Base URL of the OCR sidecar (ocr/). Empty = extraction skipped, manual entry only.</summary>
    public string OcrUrl { get; init; } = "";
    public int MaxReceiptBytes { get; init; } = 8 * 1024 * 1024;
    /// <summary>The site's own origin, for links in mail (password reset). Empty = no mail links.</summary>
    public string PublicUrl { get; init; } = "";
    /// <summary>SMTP for the password reset mail. No host = forgotten passwords go to the person's administrators.</summary>
    public string SmtpHost { get; init; } = "";
    public int SmtpPort { get; init; } = 587;
    public string SmtpUser { get; init; } = "";
    public string SmtpPassword { get; init; } = "";
    public string SmtpFrom { get; init; } = "";
    public bool SmtpTls { get; init; } = true;
    /// <summary>The accounts mailbox that month-end summaries are sent to. Empty = "Send to accounts" is off.</summary>
    public string AccountsEmail { get; init; } = "";

    public static SnapClaimOptions From(IConfiguration c)
    {
        string Get(string key, string? fallback = null)
            => c[key] ?? fallback ?? throw new InvalidOperationException($"{key} is not set");

        // A line left blank in the env file (`KEY=`) arrives as an empty string, not as missing; both mean "not set".
        string? Filled(string key) => string.IsNullOrWhiteSpace(c[key]) ? null : c[key]!.Trim();

        var key = Get("SNAPCLAIM_JWT_SIGNING_KEY");
        byte[] keyBytes;
        try { keyBytes = Convert.FromBase64String(key); }
        catch { keyBytes = Encoding.UTF8.GetBytes(key); }
        if (keyBytes.Length < 32)
            throw new InvalidOperationException("SNAPCLAIM_JWT_SIGNING_KEY must be at least 32 bytes");

        var baseDir = AppContext.BaseDirectory;
        return new SnapClaimOptions
        {
            DbConnection = Get("SNAPCLAIM_DB_CONNECTION"),
            JwtKey = keyBytes,
            JwtIssuer = Get("SNAPCLAIM_JWT_ISSUER", "snapclaim-api"),
            AccessTokenMinutes = int.TryParse(c["SNAPCLAIM_ACCESS_TOKEN_MINUTES"], out var am) ? am : 30,
            RefreshTokenDays = int.TryParse(c["SNAPCLAIM_REFRESH_TOKEN_DAYS"], out var rd) ? rd : 30,
            CorsOrigins = (c["SNAPCLAIM_CORS_ORIGINS"] ?? "")
                .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries),
            SqlDir = c["SNAPCLAIM_SQL_DIR"] ?? Path.Combine(baseDir, "db", "sql"),
            SeedDir = c["SNAPCLAIM_SEED_DIR"] ?? Path.Combine(baseDir, "db", "seed"),
            SeedDev = string.Equals(c["SNAPCLAIM_SEED_DEV"], "true", StringComparison.OrdinalIgnoreCase),
            BootstrapAdminEmail = c["SNAPCLAIM_BOOTSTRAP_ADMIN_EMAIL"] ?? "admin@snapclaim.local",
            BootstrapAdminPassword = c["SNAPCLAIM_BOOTSTRAP_ADMIN_PASSWORD"] ?? "ChangeMe123!",
            BootstrapCompanyName = c["SNAPCLAIM_COMPANY_NAME"] ?? "My Company",
            OcrUrl = c["SNAPCLAIM_OCR_URL"] ?? "",
            MaxReceiptBytes = int.TryParse(c["SNAPCLAIM_MAX_RECEIPT_BYTES"], out var mb) ? mb : 8 * 1024 * 1024,
            PublicUrl = (Filled("SNAPCLAIM_PUBLIC_URL") ?? Filled("SNAPCLAIM_PUBLIC_API_URL") ?? "").TrimEnd('/'),
            SmtpHost = (c["SNAPCLAIM_SMTP_HOST"] ?? "").Trim(),
            SmtpPort = int.TryParse(c["SNAPCLAIM_SMTP_PORT"], out var sp) ? sp : 587,
            SmtpUser = (c["SNAPCLAIM_SMTP_USER"] ?? "").Trim(),
            SmtpPassword = c["SNAPCLAIM_SMTP_PASSWORD"] ?? "",
            // The From address defaults to the SMTP user when that is itself an address (Gmail, most hosts).
            SmtpFrom = Filled("SNAPCLAIM_SMTP_FROM") ?? (Filled("SNAPCLAIM_SMTP_USER") is { } login && login.Contains('@') ? login : ""),
            SmtpTls = !string.Equals(c["SNAPCLAIM_SMTP_TLS"], "false", StringComparison.OrdinalIgnoreCase),
            AccountsEmail = Filled("SNAPCLAIM_ACCOUNTS_EMAIL") ?? "",
        };
    }
}

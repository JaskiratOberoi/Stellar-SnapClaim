using Dapper;
using Npgsql;
using SnapClaim.Api.Data;

namespace SnapClaim.Api.Services;

/// <summary>
/// Daily allowance: a fixed amount per day that goes on a person's sheet by
/// itself, already approved (claim.kind = 'allowance'). The settings live on
/// the person: the amount, whether Sundays are paid, and the first day they
/// apply to. A day's entry is written once and never rewritten, so a later
/// change of amount leaves earlier days alone, and a day an administrator
/// un-approved stays un-approved.
/// </summary>
public static class Allowances
{
    public const string Kind = "allowance";
    public const decimal Most = 100_000;
    /// <summary>How far back a start date may be set, so a slip of the finger cannot add a year of entries.</summary>
    public const int MostDaysBack = 62;

    public sealed class Settings
    {
        public decimal? DailyAllowance { get; set; }
        public bool DaSundays { get; set; }
        public DateOnly? DaFrom { get; set; }
        public bool On => DailyAllowance is > 0;
    }

    public sealed class Day
    {
        public Guid ClaimId { get; set; }
        public DateOnly Date { get; set; }
        public string Status { get; set; } = "";
        public decimal Amount { get; set; }
    }

    public static Task<Settings> Of(NpgsqlConnection conn, Guid employeeId, NpgsqlTransaction? tx = null)
        => conn.QuerySingleAsync<Settings>("SELECT daily_allowance, da_sundays, da_from FROM app_user WHERE id = @employeeId", new { employeeId }, tx);

    /// <summary>Today, as the company's clock has it.</summary>
    public static async Task<DateOnly> Today(NpgsqlConnection conn, Guid companyId, NpgsqlTransaction? tx = null)
        => DateOnly.ParseExact(await conn.ExecuteScalarAsync<string>("SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') FROM company WHERE id = @companyId", new { companyId }, tx) ?? "", "yyyy-MM-dd");

    /// <summary>
    /// Puts on the sheet every day's allowance that is due and not there yet:
    /// for each active person with an allowance, each day from their start date
    /// to today, Sundays only if theirs are paid. Safe to run at any time and
    /// from several places at once. Returns how many entries it added.
    /// </summary>
    public static async Task<int> Fill(NpgsqlConnection conn, Guid? employeeId = null, NpgsqlTransaction? tx = null)
    {
        // A company created after the migration still needs the category the entries go under.
        await conn.ExecuteAsync("""
            INSERT INTO category(company_id, code, name, icon, sort_order, is_active)
            SELECT id, 'allowance', 'Daily allowance', 'calendar', 95, false FROM company
            ON CONFLICT (company_id, code) DO NOTHING
            """, transaction: tx);
        var added = (await conn.QueryAsync<Guid>("""
            INSERT INTO claim(company_id, employee_id, kind, title, category_id, spent_on, currency, amount, status, submitted_at, decided_at)
            SELECT u.company_id, u.id, 'allowance', 'Daily allowance', k.id, d.day::date, co.currency, u.daily_allowance, 'approved', now(), now()
            FROM app_user u
            JOIN company co ON co.id = u.company_id
            LEFT JOIN category k ON k.company_id = u.company_id AND k.code = 'allowance'
            CROSS JOIN LATERAL generate_series(u.da_from::timestamp, (now() AT TIME ZONE co.timezone)::date::timestamp, interval '1 day') AS d(day)
            WHERE u.is_active AND u.daily_allowance > 0 AND u.da_from IS NOT NULL
              AND (@employeeId::uuid IS NULL OR u.id = @employeeId)
              AND (u.da_sundays OR extract(dow FROM d.day) <> 0)
            ON CONFLICT (employee_id, spent_on) WHERE kind = 'allowance' DO NOTHING
            RETURNING id
            """, new { employeeId }, tx)).ToArray();
        if (added.Length > 0)
            await conn.ExecuteAsync("INSERT INTO claim_event(claim_id, action, note) SELECT unnest(@ids), 'approved', 'Daily allowance, added automatically.'", new { ids = added }, tx);
        return added.Length;
    }

    /// <summary>One person's allowance entries for a month, a row per day that has one.</summary>
    public static async Task<List<Day>> Month(NpgsqlConnection conn, Guid employeeId, string period)
        => (await conn.QueryAsync<Day>("""
            SELECT id AS claim_id, spent_on AS date, status::text AS status, amount
            FROM claim WHERE employee_id = @employeeId AND kind = 'allowance' AND period = @period ORDER BY spent_on
            """, new { employeeId, period })).ToList();
}

/// <summary>Runs <see cref="Allowances.Fill"/> every few minutes, so each new day's allowance lands soon after midnight and days missed while the server was off are caught up.</summary>
public sealed class AllowanceClock(Db db, ILogger<AllowanceClock> log) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            try
            {
                await using var conn = await db.Open(stop);
                var added = await Allowances.Fill(conn);
                if (added > 0) log.LogInformation("Added {Count} daily allowance entr{Plural}", added, added == 1 ? "y" : "ies");
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                log.LogError(ex, "Could not add daily allowance entries; trying again in a few minutes");
            }
            try { await Task.Delay(TimeSpan.FromMinutes(10), stop); } catch (OperationCanceledException) { }
        }
    }
}

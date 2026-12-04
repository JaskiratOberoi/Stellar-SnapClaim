using Dapper;
using Npgsql;
using SnapClaim.Api.Data;

namespace SnapClaim.Api.Services;

/// <summary>
/// Daily allowance: an amount per day that goes on a person's sheet by itself,
/// already approved (claim.kind = 'allowance'). There are two amounts: one for
/// a day at HQ or in the home region, one for a day offsite. Every day starts
/// at the home amount; the person asks for a day to be paid as offsite, their
/// approvers approve that level by level, and then the day takes the offsite
/// amount. The settings live on the person: the two amounts, whether Sundays
/// are paid, and the first day they apply to. A day's entry is written once and
/// never rewritten by the clock, so a later change of amount leaves earlier
/// days alone, and a day an administrator un-approved stays un-approved.
/// </summary>
public static class Allowances
{
    public const string Kind = "allowance";
    public const decimal Most = 100_000;
    /// <summary>How far back a start date may be set, or a day marked offsite, so a slip of the finger cannot reach a year back.</summary>
    public const int MostDaysBack = 62;

    public sealed class Settings
    {
        /// <summary>Per day at HQ or in the home region; this is what the clock adds.</summary>
        public decimal? DailyAllowance { get; set; }
        /// <summary>Per day offsite or on an external visit.</summary>
        public decimal? DailyAllowanceOffsite { get; set; }
        public bool DaSundays { get; set; }
        public DateOnly? DaFrom { get; set; }
        /// <summary>Has a home amount, so the clock adds a day for them.</summary>
        public bool On => DailyAllowance is > 0;
        public bool Offsite => DailyAllowanceOffsite is > 0;
        public bool Any => On || Offsite;
    }

    /// <summary>One day's entry, as the calendars show it.</summary>
    public sealed class Day
    {
        public Guid ClaimId { get; set; }
        public DateOnly Date { get; set; }
        public string Status { get; set; } = "";
        public string Place { get; set; } = "home";
        public decimal Amount { get; set; }
        public decimal? AmountHome { get; set; }
        public string? OffsiteStatus { get; set; }
        public decimal? OffsiteAmount { get; set; }
        public string? OffsiteNote { get; set; }
        public string? OffsiteReply { get; set; }
        public int Levels { get; set; }
        public int? WaitingLevel { get; set; }
        public string? WaitingOnName { get; set; }
        public bool Paid => Status is "approved" or "cleared";
    }

    public static Task<Settings> Of(NpgsqlConnection conn, Guid employeeId, NpgsqlTransaction? tx = null)
        => conn.QuerySingleAsync<Settings>("SELECT daily_allowance, daily_allowance_offsite, da_sundays, da_from FROM app_user WHERE id = @employeeId", new { employeeId }, tx);

    /// <summary>Today, as the company's clock has it.</summary>
    public static async Task<DateOnly> Today(NpgsqlConnection conn, Guid companyId, NpgsqlTransaction? tx = null)
        => DateOnly.ParseExact(await conn.ExecuteScalarAsync<string>("SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM-DD') FROM company WHERE id = @companyId", new { companyId }, tx) ?? "", "yyyy-MM-dd");

    /// <summary>The category allowance entries go under; a company created after the migration gets it here.</summary>
    public static async Task<Guid?> Category(NpgsqlConnection conn, Guid? companyId = null, NpgsqlTransaction? tx = null)
    {
        await conn.ExecuteAsync("""
            INSERT INTO category(company_id, code, name, icon, sort_order, is_active)
            SELECT id, 'allowance', 'Daily allowance', 'calendar', 95, false FROM company
            ON CONFLICT (company_id, code) DO NOTHING
            """, transaction: tx);
        return companyId is null ? null : await conn.ExecuteScalarAsync<Guid?>("SELECT id FROM category WHERE company_id = @companyId AND code = 'allowance'", new { companyId }, tx);
    }

    /// <summary>
    /// Puts on the sheet every day's allowance that is due and not there yet:
    /// for each active person with a home amount, each day from their start
    /// date to today, Sundays only if theirs are paid. Safe to run at any time
    /// and from several places at once. Returns how many entries it added.
    /// </summary>
    public static async Task<int> Fill(NpgsqlConnection conn, Guid? employeeId = null, NpgsqlTransaction? tx = null)
    {
        await Category(conn, null, tx);
        var added = (await conn.QueryAsync<Guid>("""
            INSERT INTO claim(company_id, employee_id, kind, title, category_id, spent_on, currency, amount, amount_home, status, submitted_at, decided_at)
            SELECT u.company_id, u.id, 'allowance', 'Daily allowance', k.id, d.day::date, co.currency, u.daily_allowance, u.daily_allowance, 'approved', now(), now()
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

    /// <summary>One person's allowance entries for a month, a row per day that has one, with where any ask for offsite stands.</summary>
    public static async Task<List<Day>> Month(NpgsqlConnection conn, Guid employeeId, string period)
        => (await conn.QueryAsync<Day>("""
            SELECT c.id AS claim_id, c.spent_on AS date, c.status::text AS status, c.place, c.amount, c.amount_home,
                   c.offsite_status, c.offsite_amount, c.offsite_note, c.offsite_reply,
                   (SELECT count(*) FROM claim_approval s WHERE s.claim_id = c.id)::int AS levels,
                   w.level AS waiting_level, w.approver_name AS waiting_on_name
            FROM claim c
            LEFT JOIN LATERAL (
                SELECT s.level, a.full_name AS approver_name FROM claim_approval s JOIN app_user a ON a.id = s.approver_id
                WHERE s.claim_id = c.id AND s.status = 'pending' AND c.offsite_status = 'requested' ORDER BY s.level LIMIT 1) w ON true
            WHERE c.employee_id = @employeeId AND c.kind = 'allowance' AND c.period = @period ORDER BY c.spent_on
            """, new { employeeId, period })).ToList();

    /// <summary>
    /// The month as the calendars read it: the person's settings and each day.
    /// canRule is for an administrator's calendar, canAsk for the person's own.
    /// </summary>
    public static async Task<object> View(NpgsqlConnection conn, Guid companyId, Guid employeeId, string? period, bool canRule, bool own)
    {
        var today = await Today(conn, companyId);
        period ??= today.ToString("yyyy-MM");
        if (!System.Text.RegularExpressions.Regex.IsMatch(period, @"^\d{4}-(0[1-9]|1[0-2])$")) throw ApiException.Validation("period must be YYYY-MM");
        var settings = await Of(conn, employeeId);
        var days = await Month(conn, employeeId, period);
        return new
        {
            period, today,
            daily_allowance = settings.On ? settings.DailyAllowance : null,
            daily_allowance_offsite = settings.Offsite ? settings.DailyAllowanceOffsite : null,
            da_sundays = settings.DaSundays,
            da_from = settings.Any ? settings.DaFrom : null,
            // An administrator may un-approve a day, approve it again, or set where it is paid at.
            can_rule = canRule,
            // The person may ask for a day to be paid as offsite, back to this day.
            can_ask = own && settings.Offsite,
            earliest = Earliest(settings, today),
            days = days.Select(d => new
            {
                day = d.Date, claim_id = d.ClaimId, status = d.Status, place = d.Place, amount = d.Amount, amount_home = d.AmountHome,
                offsite_status = d.OffsiteStatus, offsite_amount = d.OffsiteAmount, offsite_note = d.OffsiteNote, offsite_reply = d.OffsiteReply,
                levels = d.Levels, waiting_level = d.WaitingLevel, waiting_on_name = d.WaitingOnName,
            }),
            paid_days = days.Count(d => d.Paid),
            paid_total = days.Where(d => d.Paid).Sum(d => d.Amount),
            offsite_days = days.Count(d => d.Paid && d.Place == "offsite"),
        };
    }

    /// <summary>The earliest day that can still be marked offsite: the person's start date, but never more than two months back.</summary>
    public static DateOnly Earliest(Settings settings, DateOnly today)
    {
        var floor = today.AddDays(-MostDaysBack);
        return settings.DaFrom is { } from && from > floor ? from : floor;
    }

    /// <summary>
    /// What approving a claim for good does to it. For a day waiting to be paid
    /// as offsite that means taking the offsite amount; for anything else these
    /// columns stay as they are.
    /// </summary>
    public const string GrantSql = """
        place = CASE WHEN offsite_status = 'requested' THEN 'offsite' ELSE place END,
        amount = CASE WHEN offsite_status = 'requested' THEN coalesce(offsite_amount, amount) ELSE amount END,
        offsite_status = CASE WHEN offsite_status = 'requested' THEN 'approved' ELSE offsite_status END
        """;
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

using Dapper;
using Npgsql;
using SnapClaim.Api.Auth;

namespace SnapClaim.Api.Services;

/// <summary>
/// Approval in levels. Each person has their approvers in order (approver_step);
/// a claim takes a copy of that order when it is submitted (claim_approval) and
/// is approved once every level has approved it. The level a submitted claim is
/// waiting at is its lowest pending row. A claim with no levels at all waits for
/// a super admin.
/// </summary>
public static class Approvals
{
    public const int MaxLevels = 5;

    public sealed class Step
    {
        public int Level { get; set; }
        public Guid ApproverId { get; set; }
        public string ApproverName { get; set; } = "";
        public string Status { get; set; } = "";
        public Guid? DecidedBy { get; set; }
        public string? DecidedByName { get; set; }
        public DateTime? DecidedAt { get; set; }
        public string? Note { get; set; }
    }

    /// <summary>A claim's levels, in order, with what each has decided.</summary>
    public static async Task<List<Step>> Steps(NpgsqlConnection conn, Guid claimId, NpgsqlTransaction? tx = null)
        => (await conn.QueryAsync<Step>("""
            SELECT s.level, s.approver_id, a.full_name AS approver_name, s.status, s.decided_by, d.full_name AS decided_by_name, s.decided_at, s.note
            FROM claim_approval s JOIN app_user a ON a.id = s.approver_id LEFT JOIN app_user d ON d.id = s.decided_by
            WHERE s.claim_id = @claimId ORDER BY s.level
            """, new { claimId }, tx)).ToList();

    /// <summary>A person's approvers as they are set, in order.</summary>
    public static async Task<List<Guid>> Named(NpgsqlConnection conn, Guid employeeId, NpgsqlTransaction? tx = null)
        => (await conn.QueryAsync<Guid>("SELECT approver_id FROM approver_step WHERE employee_id = @employeeId ORDER BY level", new { employeeId }, tx)).ToList();

    /// <summary>The same, leaving out anyone who has since left or lost the right to approve.</summary>
    private static async Task<List<Guid>> Working(NpgsqlConnection conn, Guid employeeId, NpgsqlTransaction? tx)
        => (await conn.QueryAsync<Guid>("""
            SELECT s.approver_id FROM approver_step s JOIN app_user a ON a.id = s.approver_id
            WHERE s.employee_id = @employeeId AND a.is_active AND a.role <> 'employee' ORDER BY s.level
            """, new { employeeId }, tx)).ToList();

    /// <summary>Refuses an order of approvers that cannot work: too long, repeated, the person themself, or someone who cannot approve.</summary>
    public static async Task Check(NpgsqlConnection conn, Guid companyId, Guid? employeeId, IReadOnlyList<Guid> ids)
    {
        if (ids.Count > MaxLevels) throw ApiException.Validation($"At most {MaxLevels} approvers");
        if (ids.Distinct().Count() != ids.Count) throw ApiException.Validation("Each approver can appear only once");
        if (employeeId is { } self && ids.Contains(self)) throw ApiException.Validation("Nobody approves their own claims");
        if (ids.Count == 0) return;
        var people = (await conn.QueryAsync<(Guid id, string name, string role)>(
            "SELECT id, full_name, role::text FROM app_user WHERE id = ANY(@ids) AND company_id = @companyId AND is_active", new { ids = ids.ToArray(), companyId })).ToDictionary(p => p.id);
        foreach (var id in ids)
        {
            if (!people.TryGetValue(id, out var p)) throw ApiException.Validation("Approver not found");
            if (p.role == Roles.Employee) throw ApiException.Validation($"{p.name} needs the approver, admin or super admin role to approve claims");
        }
    }

    /// <summary>
    /// Sets a person's approvers, in order, and moves their claims that are still
    /// waiting onto the new order. Returns how many of those needed nobody else
    /// and so became approved.
    /// </summary>
    public static async Task<int> Save(NpgsqlConnection conn, NpgsqlTransaction tx, Guid employeeId, IReadOnlyList<Guid> ids, Guid actorId)
    {
        await conn.ExecuteAsync("DELETE FROM approver_step WHERE employee_id = @employeeId", new { employeeId }, tx);
        for (var i = 0; i < ids.Count; i++)
            await conn.ExecuteAsync("INSERT INTO approver_step(employee_id, level, approver_id) VALUES (@employeeId, @level, @approverId)", new { employeeId, level = i + 1, approverId = ids[i] }, tx);
        await conn.ExecuteAsync("UPDATE app_user SET manager_id = @first WHERE id = @employeeId", new { employeeId, first = ids.Count > 0 ? ids[0] : (Guid?)null }, tx);

        var finished = 0;
        var waiting = await conn.QueryAsync<Guid>("SELECT id FROM claim WHERE employee_id = @employeeId AND (status = 'submitted' OR offsite_status = 'requested') ORDER BY claim_no FOR UPDATE", new { employeeId }, tx);
        foreach (var claimId in waiting.ToList())
            if (await Reroute(conn, tx, claimId, employeeId, actorId)) finished++;
        return finished;
    }

    /// <summary>A claim being submitted: its levels start afresh from the person's approvers. Returns how many there are.</summary>
    public static async Task<int> Start(NpgsqlConnection conn, NpgsqlTransaction tx, Guid claimId, Guid employeeId)
    {
        await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @claimId", new { claimId }, tx);
        var chain = await Working(conn, employeeId, tx);
        for (var i = 0; i < chain.Count; i++)
            await conn.ExecuteAsync("INSERT INTO claim_approval(claim_id, level, approver_id) VALUES (@claimId, @level, @approverId)", new { claimId, level = i + 1, approverId = chain[i] }, tx);
        return chain.Count;
    }

    /// <summary>
    /// A waiting claim after its person's approvers changed: the levels already
    /// approved stand, and the rest are whoever in the new order has not approved
    /// it yet. If that leaves nobody and somebody did approve, the claim is
    /// approved; true when that happened.
    /// </summary>
    private static async Task<bool> Reroute(NpgsqlConnection conn, NpgsqlTransaction tx, Guid claimId, Guid employeeId, Guid actorId)
    {
        var done = (await Steps(conn, claimId, tx)).Where(s => s.Status == "approved").ToList();
        await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @claimId AND status <> 'approved'", new { claimId }, tx);
        var seen = done.Select(s => s.ApproverId).Concat(done.Where(s => s.DecidedBy is not null).Select(s => s.DecidedBy!.Value)).ToHashSet();
        var level = done.Count == 0 ? 0 : done.Max(s => s.Level);
        var added = 0;
        foreach (var approverId in await Working(conn, employeeId, tx))
        {
            if (seen.Contains(approverId)) continue;
            await conn.ExecuteAsync("INSERT INTO claim_approval(claim_id, level, approver_id) VALUES (@claimId, @level, @approverId)", new { claimId, level = ++level, approverId }, tx);
            added++;
        }
        if (added > 0 || done.Count == 0) return false;
        // Above its limit and not allowed as an exception: with nobody else in the order, it waits for the super admin.
        if (await Held(conn, claimId, tx)) return false;

        var last = done[^1];
        // For a day asked to be paid as offsite, this is also what gives it the offsite amount.
        await conn.ExecuteAsync($"UPDATE claim SET status = 'approved', decided_by = @by, decided_at = now(), updated_at = now(), {Allowances.GrantSql} WHERE id = @claimId", new { claimId, by = last.DecidedBy ?? last.ApproverId }, tx);
        await conn.ExecuteAsync("INSERT INTO claim_event(claim_id, actor_id, action, note) VALUES (@claimId, @actorId, 'approved', 'The approvers changed and nobody else needs to approve this.')", new { claimId, actorId }, tx);
        return true;
    }

    /// <summary>
    /// Someone who can no longer approve (left, or now an employee): they come out
    /// of everybody's order of approvers, and the claims that were waiting on them
    /// move on. Returns how many claims became approved because of it.
    /// </summary>
    public static async Task<int> Unseat(NpgsqlConnection conn, NpgsqlTransaction tx, Guid approverId, Guid actorId)
    {
        var finished = 0;
        var people = (await conn.QueryAsync<Guid>("SELECT DISTINCT employee_id FROM approver_step WHERE approver_id = @approverId", new { approverId }, tx)).ToList();
        foreach (var employeeId in people)
            finished += await Save(conn, tx, employeeId, (await Named(conn, employeeId, tx)).Where(id => id != approverId).ToList(), actorId);
        // Claims submitted under an older order may still name them.
        var stragglers = (await conn.QueryAsync<(Guid id, Guid employee_id)>("""
            SELECT c.id, c.employee_id FROM claim c
            WHERE (c.status = 'submitted' OR c.offsite_status = 'requested') AND EXISTS (SELECT 1 FROM claim_approval s WHERE s.claim_id = c.id AND s.status = 'pending' AND s.approver_id = @approverId)
            ORDER BY c.claim_no FOR UPDATE OF c
            """, new { approverId }, tx)).ToList();
        foreach (var (id, employeeId) in stragglers)
            if (await Reroute(conn, tx, id, employeeId, actorId)) finished++;
        return finished;
    }

    public const string AutomaticNote = "Approved automatically: this person's claims need no approval.";

    /// <summary>
    /// For people whose claims need no approval (app_user.auto_approve): approves
    /// what of theirs is waiting, without anybody deciding it. That is a claim
    /// they have just submitted, a day they have just asked to be paid as
    /// offsite, or whatever was already waiting when the setting was switched
    /// on. Narrow it to one person or one claim, or leave both out to settle
    /// everyone's. Returns how many it approved.
    /// </summary>
    public static async Task<int> ApproveAutomatically(NpgsqlConnection conn, NpgsqlTransaction? tx, Guid? employeeId = null, Guid? claimId = null)
    {
        var waiting = (await conn.QueryAsync<(Guid id, bool asked)>("""
            SELECT c.id, coalesce(c.offsite_status = 'requested', false) AS asked
            FROM claim c JOIN app_user u ON u.id = c.employee_id
            WHERE u.auto_approve AND (c.status = 'submitted' OR c.offsite_status = 'requested')
              AND NOT (c.over_limit AND c.exception_at IS NULL)  -- above its limit: that one waits for the super admin
              AND (@employeeId::uuid IS NULL OR u.id = @employeeId) AND (@claimId::uuid IS NULL OR c.id = @claimId)
            ORDER BY c.claim_no FOR UPDATE OF c
            """, new { employeeId, claimId }, tx)).ToList();
        foreach (var (id, asked) in waiting)
        {
            await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id AND status = 'pending'", new { id }, tx);
            // Nobody decided it, so decided_by stays empty; the sheets say "approved automatically".
            await conn.ExecuteAsync($"UPDATE claim SET status = 'approved', decided_by = NULL, decided_at = now(), updated_at = now(), {Allowances.GrantSql} WHERE id = @id", new { id }, tx);
            await conn.ExecuteAsync("INSERT INTO claim_event(claim_id, action, note) VALUES (@id, @action, @note)", new { id, action = asked ? "offsite_approved" : "approved", note = AutomaticNote }, tx);
            // The company's audit trail has it too, with nobody as the one who did it.
            await conn.ExecuteAsync("""
                INSERT INTO audit_log(company_id, actor_id, actor_name, action, entity_type, entity_id, summary, details)
                SELECT c.company_id, NULL, 'System', 'approval.automatic', 'claim', c.id::text,
                       'Approved claim #' || c.claim_no || ' "' || c.title || '" of ' || e.full_name || ' for ' || trim(to_char(c.amount, 'FM999999990.00')) || ' automatically',
                       jsonb_build_object('automatic', true, 'offsite', @asked)
                FROM claim c JOIN app_user e ON e.id = c.employee_id WHERE c.id = @id
                """, new { id, asked }, tx);
        }
        return waiting.Count;
    }

    /// <summary>Above its limit and not yet allowed as an exception: whatever its approvers say, it is not approved until the super admin allows it.</summary>
    public static Task<bool> Held(NpgsqlConnection conn, Guid claimId, NpgsqlTransaction? tx = null)
        => conn.ExecuteScalarAsync<bool>("SELECT over_limit AND exception_at IS NULL FROM claim WHERE id = @claimId", new { claimId }, tx);

    /// <summary>Would this person's approval now be the last the claim needs? The level after the waiting one, if it is theirs too, is covered by the same approval.</summary>
    public static bool IsLast(IEnumerable<Step> steps, Guid userId)
    {
        var rest = steps.Where(s => s.Status == "pending").Skip(1).ToList();
        return rest.Count == 0 || (rest.Count == 1 && rest[0].ApproverId == userId);
    }

    public static Task<bool> IsAutomatic(NpgsqlConnection conn, Guid employeeId, NpgsqlTransaction? tx = null)
        => conn.ExecuteScalarAsync<bool>("SELECT auto_approve FROM app_user WHERE id = @employeeId", new { employeeId }, tx);

    /// <summary>"Priya Approver, then Meera Admin": a person's approvers as a phrase, or null when none are set.</summary>
    public const string NamesSql = "(SELECT string_agg(a.full_name, ', then ' ORDER BY s.level) FROM approver_step s JOIN app_user a ON a.id = s.approver_id WHERE s.employee_id = e.id)";
}

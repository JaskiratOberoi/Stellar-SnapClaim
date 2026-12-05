using System.Text.Json;
using Dapper;
using Npgsql;
using SnapClaim.Api.Auth;
using SnapClaim.Api.Data;
using SnapClaim.Api.Services;

namespace SnapClaim.Api.Endpoints;

public static class ClaimEndpoints
{
    public sealed record LineInput(string Description, decimal? Quantity, decimal? UnitPrice, decimal Amount);

    public sealed record ClaimInput(
        string Title, Guid? CategoryId, string? Vendor, DateOnly SpentOn, string? Currency, decimal Amount, decimal? TaxAmount,
        string? Notes, List<LineInput>? Lines, List<Guid>? ReceiptIds, bool Submit = false,
        // Meals only: "team" with the colleagues who were there, or "client" with the number of guests, their names, or both.
        string? MealKind = null, List<MealPerson>? MealPeople = null, int? MealPax = null);

    public sealed record UnapproveRequest(string? Note);

    public sealed record ExceptionRequest(string? Note);

    public sealed class ClaimRow
    {
        public Guid Id { get; set; }
        public long ClaimNo { get; set; }
        /// <summary>'expense' for a claim someone filed; 'allowance' for one day's daily allowance, which the server adds already approved.</summary>
        public string Kind { get; set; } = "expense";
        public bool IsAllowance => Kind == Allowances.Kind;
        /// <summary>Who a meal was with: a team meal's colleagues, or a client meal's guests.</summary>
        public string? MealKind { get; set; }
        public string MealPeople { get; set; } = "[]";
        public int? MealPax { get; set; }
        public MealOf Meal => MealOf.Read(MealKind, MealPeople, MealPax);
        /// <summary>An allowance entry: what it is paid at, what it is worth at the home amount (null if the day has none), and the person's ask to have it paid as offsite.</summary>
        public string Place { get; set; } = "home";
        public decimal? AmountHome { get; set; }
        public string? OffsiteStatus { get; set; }
        public decimal? OffsiteAmount { get; set; }
        public string? OffsiteNote { get; set; }
        public string? OffsiteReply { get; set; }
        /// <summary>A day waiting on its approvers to be paid as offsite. Until they decide it stays as it is.</summary>
        public bool IsOffsiteAsk => IsAllowance && OffsiteStatus == "requested";
        /// <summary>Waiting on an approver: a submitted claim, or a day asked to be paid as offsite.</summary>
        public bool Open => Status == "submitted" || IsOffsiteAsk;
        /// <summary>What the approver is being asked to approve.</summary>
        public decimal AskedAmount => IsOffsiteAsk ? OffsiteAmount ?? Amount : Amount;
        public string EmployeeRole { get; set; } = "";
        public Guid EmployeeId { get; set; }
        public string EmployeeName { get; set; } = "";
        public string? EmployeeCode { get; set; }
        public string? Department { get; set; }
        public string Title { get; set; } = "";
        public Guid? CategoryId { get; set; }
        public string? CategoryCode { get; set; }
        public string? CategoryName { get; set; }
        public string? Vendor { get; set; }
        public DateOnly SpentOn { get; set; }
        public string Period { get; set; } = "";
        public string Currency { get; set; } = "";
        public decimal Amount { get; set; }
        public decimal TaxAmount { get; set; }
        public string? Notes { get; set; }
        public string Status { get; set; } = "";
        public string PolicyFlags { get; set; } = "[]";
        /// <summary>
        /// Above a spending limit. Its approvers and the administrators see that;
        /// the person who filed it does not. After its approvers it waits for the
        /// super admin, who allows it as an exception, with a reason, or rejects it.
        /// </summary>
        public bool OverLimit { get; set; }
        public string? ExceptionNote { get; set; }
        public string? ExceptionByName { get; set; }
        public DateTime? ExceptionAt { get; set; }
        /// <summary>Not to be approved until the super admin allows it as an exception.</summary>
        public bool Held => OverLimit && ExceptionAt is null;
        public DateTime? SubmittedAt { get; set; }
        public Guid? DecidedBy { get; set; }
        public string? DecidedByName { get; set; }
        public DateTime? DecidedAt { get; set; }
        public string? DecisionNote { get; set; }
        public DateTime? ClearedAt { get; set; }
        public int ReceiptCount { get; set; }
        /// <summary>How many approvers this claim passes through; 0 when it has none and waits for a super admin.</summary>
        public int ApprovalLevels { get; set; }
        /// <summary>The level a submitted claim is waiting at, and whose it is. Null once decided, or when there are no levels.</summary>
        public int? WaitingLevel { get; set; }
        public Guid? WaitingOn { get; set; }
        public string? WaitingOnName { get; set; }
        public DateTime CreatedAt { get; set; }
        public DateTime UpdatedAt { get; set; }
    }

    public sealed class LineRow
    {
        public Guid Id { get; set; }
        public string Description { get; set; } = "";
        public decimal Quantity { get; set; }
        public decimal? UnitPrice { get; set; }
        public decimal Amount { get; set; }
    }

    public sealed class EventRow
    {
        public Guid Id { get; set; }
        public string Action { get; set; } = "";
        public string? Note { get; set; }
        public string? ActorName { get; set; }
        public DateTime CreatedAt { get; set; }
        /// <summary>What exactly changed, as JSON: {"changes": [{field, label, from, to}]} for an edit.</summary>
        public string Details { get; set; } = "{}";
        public string? Ip { get; set; }
    }

    /// <summary>One field of a record before and after an edit, in words a person reads.</summary>
    public sealed record Change(string Field, string Label, string? From, string? To);

    public sealed record CommentInput(string? Body, Guid? ReceiptId, Guid? ParentId);

    public sealed class CommentRow
    {
        public Guid Id { get; set; }
        public Guid AuthorId { get; set; }
        public string AuthorName { get; set; } = "";
        public string AuthorRole { get; set; } = "";
        public bool ByClaimant { get; set; }
        public bool ByApprover { get; set; }
        public string Body { get; set; } = "";
        public Guid? ReceiptId { get; set; }
        public Guid? ParentId { get; set; }
        public DateTime CreatedAt { get; set; }
    }

    /// <summary>How many comments a claim has, and how many of them the caller has not seen.</summary>
    public readonly record struct Talk(int Total, int Unread);

    public static async Task<Dictionary<Guid, Talk>> CommentCounts(NpgsqlConnection conn, Guid userId, IEnumerable<Guid> claimIds)
    {
        var ids = claimIds.ToArray();
        if (ids.Length == 0) return [];
        var rows = await conn.QueryAsync<(Guid claim_id, int total, int unread)>("""
            SELECT m.claim_id, count(*)::int AS total,
                   count(*) FILTER (WHERE m.author_id <> @userId AND (s.seen_at IS NULL OR m.created_at > s.seen_at))::int AS unread
            FROM claim_comment m LEFT JOIN claim_comment_seen s ON s.claim_id = m.claim_id AND s.user_id = @userId
            WHERE m.claim_id = ANY(@ids) GROUP BY m.claim_id
            """, new { userId, ids });
        return rows.ToDictionary(r => r.claim_id, r => new Talk(r.total, r.unread));
    }

    /// <summary>A list of claims as the app reads it, each with its comment counts for the caller.</summary>
    public static async Task<List<object>> ShapeAll(NpgsqlConnection conn, Current me, IReadOnlyList<ClaimRow> rows)
    {
        var talk = await CommentCounts(conn, me.UserId, rows.Select(r => r.Id));
        return rows.Select(r => Shape(r, talk.TryGetValue(r.Id, out var t) ? t : default, Veiled(me, r))).ToList();
    }

    public const string ClaimSql = """
        SELECT c.id, c.claim_no, c.kind, c.meal_kind, c.meal_people::text AS meal_people, c.meal_pax, c.place, c.amount_home, c.offsite_status, c.offsite_amount, c.offsite_note, c.offsite_reply, c.employee_id, e.full_name AS employee_name, e.employee_code, e.department, e.role::text AS employee_role,
               c.title, c.category_id, k.code AS category_code, k.name AS category_name, c.vendor, c.spent_on, c.period,
               c.currency, c.amount, c.tax_amount, c.notes, c.status::text AS status, c.policy_flags::text AS policy_flags,
               c.over_limit, c.exception_note, x.full_name AS exception_by_name, c.exception_at,
               c.submitted_at, c.decided_by, d.full_name AS decided_by_name, c.decided_at, c.decision_note, c.cleared_at,
               (SELECT count(*) FROM receipt r WHERE r.claim_id = c.id)::int AS receipt_count,
               (SELECT count(*) FROM claim_approval s WHERE s.claim_id = c.id)::int AS approval_levels,
               w.level AS waiting_level, w.approver_id AS waiting_on, w.approver_name AS waiting_on_name, c.created_at, c.updated_at
        FROM claim c
        JOIN app_user e ON e.id = c.employee_id
        LEFT JOIN category k ON k.id = c.category_id
        LEFT JOIN app_user d ON d.id = c.decided_by
        LEFT JOIN app_user x ON x.id = c.exception_by
        LEFT JOIN LATERAL (
            SELECT s.level, s.approver_id, a.full_name AS approver_name
            FROM claim_approval s JOIN app_user a ON a.id = s.approver_id
            WHERE s.claim_id = c.id AND s.status = 'pending' AND (c.status = 'submitted' OR c.offsite_status = 'requested')
            ORDER BY s.level LIMIT 1) w ON true
        """;

    /// <summary>Claims waiting on an approver: submitted ones, and days asked to be paid as offsite.</summary>
    public const string OpenSql = "(c.status = 'submitted' OR c.offsite_status = 'requested')";

    /// <summary>Claims in which the caller is one of the approvers, at any level.</summary>
    public const string ApproverOf = "EXISTS (SELECT 1 FROM claim_approval s WHERE s.claim_id = c.id AND s.approver_id = @userId)";

    /// <summary>
    /// The caller filed this claim, and so is not told that it is above a limit:
    /// they get it without those flags, the mark, or the exception. A super
    /// admin sees their own as it is.
    /// </summary>
    public static bool Veiled(Current me, ClaimRow c) => c.EmployeeId == me.UserId && !me.IsSuperAdmin;

    /// <summary>What the history leaves out for the person who filed the claim.</summary>
    private static readonly string[] VeiledEvents = ["exception_allowed", "exception_cleared"];

    public static object Shape(ClaimRow c) => Shape(c, default);

    public static object Shape(ClaimRow c, Talk talk, bool veiled = false) => new
    {
        id = c.Id, claim_no = c.ClaimNo, kind = c.Kind,
        place = c.Place, amount_home = c.AmountHome, offsite_status = c.OffsiteStatus, offsite_amount = c.OffsiteAmount, offsite_note = c.OffsiteNote, offsite_reply = c.OffsiteReply,
        employee = new { id = c.EmployeeId, full_name = c.EmployeeName, employee_code = c.EmployeeCode, department = c.Department },
        title = c.Title,
        category = c.CategoryId is null ? null : new { id = c.CategoryId, code = c.CategoryCode, name = c.CategoryName },
        vendor = c.Vendor, spent_on = c.SpentOn, period = c.Period, currency = c.Currency, amount = c.Amount, tax_amount = c.TaxAmount,
        notes = c.Notes, status = c.Status,
        meal = c.MealKind is null ? null : new { kind = c.MealKind, people = JsonDocument.Parse(c.MealPeople).RootElement.Clone(), pax = c.MealPax, words = c.Meal.Words },
        policy_flags = JsonDocument.Parse(veiled ? PolicyEngine.Veil(c.PolicyFlags) : c.PolicyFlags).RootElement.Clone(),
        over_limit = c.OverLimit && !veiled,
        exception = c.ExceptionAt is null || veiled ? null : new { note = c.ExceptionNote, by_name = c.ExceptionByName, at = c.ExceptionAt },
        submitted_at = c.SubmittedAt, decided_by_name = c.DecidedByName, decided_at = c.DecidedAt, decision_note = c.DecisionNote,
        cleared_at = c.ClearedAt, receipt_count = c.ReceiptCount,
        approval_levels = c.ApprovalLevels, waiting_level = c.WaitingLevel, waiting_on_id = c.WaitingOn, waiting_on_name = c.WaitingOnName,
        comments = talk.Total, unread_comments = talk.Unread,
        created_at = c.CreatedAt, updated_at = c.UpdatedAt,
    };

    public static void Map(RouteGroupBuilder api)
    {
        var g = api.MapGroup("/claims");

        // scope=mine (default) | team (claims I am an approver of) | all (admins). Filters: status, period, employee_id, q.
        g.MapGet("/", async (HttpContext http, Db db, string? scope, string? status, string? period, Guid? employeeId, string? q, int? limit, int? offset) =>
        {
            var me = Current.From(http.User);
            scope ??= "mine";
            var where = new List<string> { "c.company_id = @companyId" };
            switch (scope)
            {
                case "mine": where.Add("c.employee_id = @userId"); break;
                case "team": me.RequireApprover(); if (!me.DecidesAll) where.Add(ApproverOf); where.Add("c.status <> 'draft'"); break;
                case "all": me.RequireReviewer(); where.Add("c.status <> 'draft'"); break;
                default: throw ApiException.Validation("scope must be mine, team or all");
            }
            if (!string.IsNullOrEmpty(status)) where.Add("c.status = ANY(@statuses::claim_status[])");
            if (!string.IsNullOrEmpty(period)) where.Add("c.period = @period");
            if (employeeId is not null) where.Add("c.employee_id = @employeeId");
            if (!string.IsNullOrWhiteSpace(q)) where.Add("(c.title ILIKE @q OR c.vendor ILIKE @q OR e.full_name ILIKE @q OR c.claim_no::text = @qexact)");
            var take = Math.Clamp(limit ?? 200, 1, 1000);
            var skip = Math.Max(offset ?? 0, 0);

            await using var conn = await db.Open();
            var args = new
            {
                companyId = me.CompanyId, userId = me.UserId, statuses = (status ?? "").Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries),
                period, employeeId, q = $"%{q?.Trim()}%", qexact = q?.Trim(), take, skip,
            };
            var sqlWhere = " WHERE " + string.Join(" AND ", where);
            var total = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM claim c JOIN app_user e ON e.id = c.employee_id" + sqlWhere, args);
            var rows = await conn.QueryAsync<ClaimRow>(ClaimSql + sqlWhere + " ORDER BY c.spent_on DESC, c.claim_no DESC LIMIT @take OFFSET @skip", args);
            return Results.Ok(new { items = await ShapeAll(conn, me, rows.ToList()), total });
        }).RequireAuthorization(Policies.User);

        g.MapGet("/{id:guid}", async (Guid id, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var claim = await Load(conn, me, id);
            return Results.Ok(await Detail(conn, me, claim));
        }).RequireAuthorization(Policies.User);

        g.MapPost("/", async (ClaimInput input, HttpContext http, Db db, Mailer mailer) =>
        {
            var me = Current.From(http.User);
            Validate(input);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var currency = input.Currency?.ToUpperInvariant() ?? await conn.ExecuteScalarAsync<string>("SELECT currency FROM company WHERE id = @id", new { id = me.CompanyId }, tx) ?? "INR";
            var id = await conn.ExecuteScalarAsync<Guid>("""
                INSERT INTO claim(company_id, employee_id, title, category_id, vendor, spent_on, currency, amount, tax_amount, notes)
                VALUES (@companyId, @userId, @title, @categoryId, @vendor, @spentOn, @currency, @amount, @tax, @notes) RETURNING id
                """, new { companyId = me.CompanyId, userId = me.UserId, title = input.Title.Trim(), input.CategoryId, vendor = input.Vendor?.Trim(), input.SpentOn, currency, input.Amount, tax = input.TaxAmount ?? 0, notes = input.Notes?.Trim() }, tx);
            await SaveLines(conn, tx, id, input.Lines);
            await AttachReceipts(conn, tx, me, id, input.ReceiptIds);
            await SaveMeal(conn, tx, id, await MealOf.From(conn, tx, me.CompanyId, me.UserId, input.CategoryId, input.MealKind, input.MealPeople, input.MealPax));
            await Event(conn, tx, id, me.UserId, "created", null, null, http);
            await Audit.Log(conn, tx, http, me, "claim.create", "claim", id, $"Created claim \"{input.Title.Trim()}\" for {input.Amount:0.##}", new { input.Amount, input.SpentOn, input.CategoryId });
            var over = input.Submit && await Submit(conn, tx, me, id, http);
            await tx.CommitAsync();
            if (over) TellSuperAdmins(db, mailer, id);
            var claim = await Load(conn, me, id);
            return Results.Created($"/api/v1/claims/{id}", await Detail(conn, me, claim));
        }).RequireAuthorization(Policies.User);

        g.MapPut("/{id:guid}", async (Guid id, ClaimInput input, HttpContext http, Db db, Mailer mailer) =>
        {
            var me = Current.From(http.User);
            Validate(input);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var claim = await Load(conn, me, id, tx);
            if (claim.IsAllowance) throw ApiException.Conflict("allowance", "A daily allowance entry cannot be edited");
            var own = claim.EmployeeId == me.UserId;
            var ownEditable = own && (claim.Status is "draft" or "rejected");
            var approverEditable = claim.Status == "submitted" && me.MayDecide(claim.EmployeeId, claim.WaitingOn);
            if (!ownEditable && !approverEditable)
                throw own
                    ? ApiException.Conflict("not_editable", $"A {claim.Status} claim cannot be edited after submission; withdraw it first")
                    : ApiException.Forbidden("Only the claimant, the approver it is waiting on or the super admin can edit this claim");
            if (approverEditable && input.Submit) throw ApiException.Validation("An approver edits a submitted claim in place; it stays submitted");
            // What this save changes, field by field, read before anything is written.
            var meal = await MealOf.From(conn, tx, me.CompanyId, claim.EmployeeId, input.CategoryId, input.MealKind, input.MealPeople, input.MealPax);
            var changes = await Changes(conn, tx, claim, input, meal);
            await conn.ExecuteAsync("""
                UPDATE claim SET title = @title, category_id = @categoryId, vendor = @vendor, spent_on = @spentOn, currency = coalesce(@currency, currency),
                                 amount = @amount, tax_amount = @tax, notes = @notes, updated_at = now()
                WHERE id = @id
                """, new { id, title = input.Title.Trim(), input.CategoryId, vendor = input.Vendor?.Trim(), input.SpentOn, currency = input.Currency?.ToUpperInvariant(), input.Amount, tax = input.TaxAmount ?? 0, notes = input.Notes?.Trim() }, tx);
            await conn.ExecuteAsync("DELETE FROM claim_line WHERE claim_id = @id", new { id }, tx);
            await SaveLines(conn, tx, id, input.Lines);
            await SaveMeal(conn, tx, id, meal);
            await conn.ExecuteAsync("UPDATE receipt SET claim_id = NULL WHERE claim_id = @id AND NOT (id = ANY(@keep))", new { id, keep = input.ReceiptIds?.ToArray() ?? [] }, tx);
            await AttachReceipts(conn, tx, me, id, input.ReceiptIds);
            await Event(conn, tx, id, me.UserId, "updated", changes.Count == 0 ? "Saved with nothing changed." : $"Changed: {string.Join(", ", changes.Select(c => c.Label.ToLowerInvariant()))}.", new { changes }, http);
            await Audit.Log(conn, tx, http, me, approverEditable ? "claim.edit_as_approver" : "claim.update", "claim", id, approverEditable ? $"Edited submitted claim #{claim.ClaimNo} \"{input.Title.Trim()}\" ({claim.EmployeeName}) to {input.Amount:0.##}" : $"Updated claim \"{input.Title.Trim()}\" to {input.Amount:0.##}", new { changes });
            // An approver's change is checked against the limits again, so it cannot carry the claim over one unseen.
            var over = approverEditable ? await Recheck(conn, tx, me, claim, http) : input.Submit && await Submit(conn, tx, me, id, http);
            await tx.CommitAsync();
            if (over) TellSuperAdmins(db, mailer, id);
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.User);

        g.MapPost("/{id:guid}/submit", async (Guid id, HttpContext http, Db db, Mailer mailer) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var claim = await Load(conn, me, id, tx);
            if (claim.EmployeeId != me.UserId) throw ApiException.Forbidden("Only the claimant can submit a claim");
            var over = await Submit(conn, tx, me, id, http);
            await tx.CommitAsync();
            if (over) TellSuperAdmins(db, mailer, id);
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.User);

        // Pull a submitted claim back to draft before it is finally decided; approvals already given at earlier levels are dropped.
        g.MapPost("/{id:guid}/withdraw", async (Guid id, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var n = await conn.ExecuteAsync("UPDATE claim SET status = 'draft', submitted_at = NULL, over_limit = false, exception_note = NULL, exception_by = NULL, exception_at = NULL, updated_at = now() WHERE id = @id AND employee_id = @userId AND status = 'submitted' AND kind = 'expense'", new { id, userId = me.UserId });
            if (n == 0) throw ApiException.Conflict("not_withdrawable", "Only your own submitted claims can be withdrawn");
            await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id", new { id });
            await Event(conn, null, id, me.UserId, "withdrawn", null, http: http);
            await Audit.Log(conn, null, http, me, "claim.withdraw", "claim", id, "Withdrew a submitted claim back to draft");
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.User);

        g.MapDelete("/{id:guid}", async (Guid id, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            var n = await conn.ExecuteAsync("DELETE FROM claim WHERE id = @id AND employee_id = @userId AND status IN ('draft','rejected') AND kind = 'expense'", new { id, userId = me.UserId });
            if (n == 0) throw ApiException.Conflict("not_deletable", "Only your own draft or rejected claims can be deleted");
            await Audit.Log(conn, null, http, me, "claim.delete", "claim", id, "Deleted a draft or rejected claim");
            return Results.NoContent();
        }).RequireAuthorization(Policies.User);

        // A comment on the claim: from whoever filed it, or anyone who may look at it. About the expense, or one of its
        // receipts; and it may answer an earlier comment. Comments are not edited or removed afterwards.
        g.MapPost("/{id:guid}/comments", async (Guid id, CommentInput input, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var body = input.Body?.Trim();
            if (string.IsNullOrEmpty(body)) throw ApiException.Validation("Write the comment first");
            if (body.Length > 2000) throw ApiException.Validation("Keep a comment under 2000 characters");
            await using var conn = await db.Open();
            var claim = await Load(conn, me, id);
            if (input.ReceiptId is { } receiptId && !await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM receipt WHERE id = @receiptId AND claim_id = @id)", new { receiptId, id }))
                throw ApiException.Validation("That receipt is not on this claim");
            // A reply to a reply joins the comment that started the thread.
            Guid? parent = null;
            if (input.ParentId is { } parentId)
                parent = await conn.ExecuteScalarAsync<Guid?>("SELECT coalesce(parent_id, id) FROM claim_comment WHERE id = @parentId AND claim_id = @id", new { parentId, id })
                    ?? throw ApiException.Validation("That comment is not on this claim");

            await using var tx = await conn.BeginTransactionAsync();
            var commentId = await conn.ExecuteScalarAsync<Guid>(
                "INSERT INTO claim_comment(claim_id, author_id, body, receipt_id, parent_id) VALUES (@id, @userId, @body, @receipt, @parent) RETURNING id",
                new { id, userId = me.UserId, body, receipt = input.ReceiptId, parent }, tx);
            var preview = body.Length > 140 ? body[..140] + "…" : body;
            await Event(conn, tx, id, me.UserId, parent is null ? "commented" : "replied", preview, new { comment_id = commentId, receipt_id = input.ReceiptId, reply_to = parent }, http);
            await Audit.Log(conn, tx, http, me, "claim.comment", "claim", id,
                $"{(parent is null ? "Commented" : "Replied")} on claim #{claim.ClaimNo} \"{claim.Title}\" of {claim.EmployeeName}{(input.ReceiptId is null ? "" : ", about a receipt")}: {preview}",
                new { comment_id = commentId, receipt_id = input.ReceiptId, reply_to = parent, body });
            await tx.CommitAsync();
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.User);

        // The super admin allows a claim above its limit as an exception, and says why. If its approvers are done with
        // it, that approves it; if not, it goes on through them and is approved when the last of them has.
        g.MapPost("/{id:guid}/exception", async (Guid id, ExceptionRequest req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var note = req.Note?.Trim();
            if (string.IsNullOrEmpty(note)) throw ApiException.Validation("Say why this is allowed above the limit");
            if (note.Length > 1000) throw ApiException.Validation("Keep the reason under 1000 characters");
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var claim = await Load(conn, me, id, tx, forUpdate: true);
            if (claim.EmployeeId == me.UserId) throw ApiException.Forbidden("Nobody allows an exception on their own claim");
            if (claim.Status != "submitted" || !claim.OverLimit) throw ApiException.Conflict("not_over_limit", "Only a claim that is waiting and above its limit can be allowed as an exception");
            if (claim.ExceptionAt is not null) throw ApiException.Conflict("already_allowed", "This claim was already allowed as an exception");
            await AllowException(conn, tx, me, claim, note, http);
            if (claim.WaitingOn is null)
            {
                // Nothing of this reaches the person who filed it: the reason stays with the exception.
                await conn.ExecuteAsync("UPDATE claim SET status = 'approved', decided_by = @userId, decided_at = now(), decision_note = NULL, updated_at = now() WHERE id = @id", new { id, userId = me.UserId }, tx);
                await Event(conn, tx, id, me.UserId, "approved", null, http: http);
                await Audit.Log(conn, tx, http, me, "approval.approve", "claim", id, $"Approved claim #{claim.ClaimNo} \"{claim.Title}\" of {claim.EmployeeName} for {claim.Amount:0.##} as an exception", new { exception = true, levels = claim.ApprovalLevels });
            }
            await tx.CommitAsync();
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.SuperAdmin);

        // One day's daily allowance, taken off: it stays on the sheet as rejected, so it is not paid and the clock does not add it again.
        g.MapPost("/{id:guid}/unapprove", async (Guid id, UnapproveRequest? req, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            var note = string.IsNullOrWhiteSpace(req?.Note) ? "Not payable for this day" : req!.Note!.Trim();
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var claim = await Load(conn, me, id, tx, forUpdate: true);
            if (!MayRuleOnAllowance(me, claim)) throw ApiException.Forbidden("Only an administrator can un-approve a day's allowance");
            if (claim.Status != "approved")
                throw ApiException.Conflict("not_approved", claim.Status == "cleared" ? "This day was already cleared when the month was closed" : "This day's allowance is not approved");
            // An ask to have the day paid as offsite goes with it; a day already paid as offsite keeps that for when it is approved again.
            await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id AND status = 'pending'", new { id }, tx);
            await conn.ExecuteAsync("""
                UPDATE claim SET status = 'rejected', decided_by = @userId, decided_at = now(), decision_note = @note, updated_at = now(),
                                 offsite_status = CASE WHEN offsite_status = 'requested' THEN NULL ELSE offsite_status END
                WHERE id = @id
                """, new { id, userId = me.UserId, note }, tx);
            await Event(conn, tx, id, me.UserId, "unapproved", note, http: http);
            await Audit.Log(conn, tx, http, me, "allowance.unapprove", "claim", id, $"Un-approved {claim.EmployeeName}'s daily allowance for {claim.SpentOn:d MMM yyyy} ({claim.Amount:0.##})", new { note, day = claim.SpentOn });
            await tx.CommitAsync();
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.Reviewer);

        // ...and put back.
        g.MapPost("/{id:guid}/reapprove", async (Guid id, HttpContext http, Db db) =>
        {
            var me = Current.From(http.User);
            await using var conn = await db.Open();
            await using var tx = await conn.BeginTransactionAsync();
            var claim = await Load(conn, me, id, tx, forUpdate: true);
            if (!MayRuleOnAllowance(me, claim)) throw ApiException.Forbidden("Only an administrator can approve a day's allowance again");
            if (claim.Status != "rejected" || claim.AmountHome is null) throw ApiException.Conflict("not_unapproved", "This day's allowance is not un-approved");
            await conn.ExecuteAsync("UPDATE claim SET status = 'approved', decided_by = @userId, decided_at = now(), decision_note = NULL, updated_at = now() WHERE id = @id", new { id, userId = me.UserId }, tx);
            await Event(conn, tx, id, me.UserId, "approved", "Daily allowance approved again.", http: http);
            await Audit.Log(conn, tx, http, me, "allowance.reapprove", "claim", id, $"Approved {claim.EmployeeName}'s daily allowance for {claim.SpentOn:d MMM yyyy} again ({claim.Amount:0.##})", new { day = claim.SpentOn });
            await tx.CommitAsync();
            return Results.Ok(await Detail(conn, me, await Load(conn, me, id)));
        }).RequireAuthorization(Policies.Reviewer);
    }

    /// <summary>
    /// Who may un-approve a day's allowance or approve it again: whoever may
    /// look after that person under People. The super admin for anyone,
    /// themself included; an admin for employees and approvers.
    /// </summary>
    private static bool MayRuleOnAllowance(Current me, ClaimRow claim) => claim.IsAllowance && me.IsReviewer && me.MayAssign(claim.EmployeeRole);

    private static void Validate(ClaimInput input)
    {
        if (string.IsNullOrWhiteSpace(input.Title)) throw ApiException.Validation("Title is required");
        if (input.Amount <= 0) throw ApiException.Validation("Amount must be greater than zero");
        if (input.TaxAmount is < 0) throw ApiException.Validation("Tax cannot be negative");
        if (input.TaxAmount is { } t && t > input.Amount) throw ApiException.Validation("Tax cannot exceed the amount");
        if (input.Currency is { Length: not 3 }) throw ApiException.Validation("Currency must be a 3-letter code");
        foreach (var line in input.Lines ?? [])
            if (string.IsNullOrWhiteSpace(line.Description)) throw ApiException.Validation("Every line needs a description");
    }

    private static async Task SaveLines(NpgsqlConnection conn, NpgsqlTransaction tx, Guid claimId, List<LineInput>? lines)
    {
        var i = 0;
        foreach (var line in lines ?? [])
            await conn.ExecuteAsync("INSERT INTO claim_line(claim_id, sort_order, description, quantity, unit_price, amount) VALUES (@claimId, @i, @d, @q, @u, @a)",
                new { claimId, i = i++, d = line.Description.Trim(), q = line.Quantity ?? 1, u = line.UnitPrice, a = line.Amount }, tx);
    }

    private static async Task AttachReceipts(NpgsqlConnection conn, NpgsqlTransaction tx, Current me, Guid claimId, List<Guid>? receiptIds)
    {
        if (receiptIds is null || receiptIds.Count == 0) return;
        var n = await conn.ExecuteAsync(
            // One's own loose receipts can be attached; receipts already on this claim stay, whoever is saving (an approver editing it, say).
            "UPDATE receipt SET claim_id = @claimId WHERE id = ANY(@ids) AND company_id = @companyId AND ((uploaded_by = @userId AND claim_id IS NULL) OR claim_id = @claimId)",
            new { claimId, ids = receiptIds.ToArray(), companyId = me.CompanyId, userId = me.UserId }, tx);
        if (n != receiptIds.Distinct().Count()) throw ApiException.Validation("One or more receipts are missing or belong to another claim");
    }

    /// <summary>
    /// Records that the super admin allows a claim above its limit, and why. The
    /// reason is kept with the exception, away from the notes the person who
    /// filed the claim can read.
    /// </summary>
    public static async Task AllowException(NpgsqlConnection conn, NpgsqlTransaction tx, Current me, ClaimRow claim, string note, HttpContext http)
    {
        await conn.ExecuteAsync("UPDATE claim SET exception_note = @note, exception_by = @userId, exception_at = now(), updated_at = now() WHERE id = @id", new { id = claim.Id, userId = me.UserId, note }, tx);
        await Event(conn, tx, claim.Id, me.UserId, "exception_allowed", note, http: http);
        await Audit.Log(conn, tx, http, me, "approval.exception", "claim", claim.Id,
            $"Allowed claim #{claim.ClaimNo} \"{claim.Title}\" of {claim.EmployeeName} for {claim.Amount:0.##} as an exception above its limit: {note}",
            new { note, limits = PolicyEngine.Limits(claim.PolicyFlags) });
    }

    /// <summary>
    /// A submitted claim after an approver changed it: its flags are worked out
    /// again. If it is now above a limit it falls under the hold, and if it no
    /// longer is, the hold goes. An exception already allowed stands only while
    /// the amount has not gone up. True when the claim has just come under the
    /// hold, so the super admins are to be told.
    /// </summary>
    private static async Task<bool> Recheck(NpgsqlConnection conn, NpgsqlTransaction tx, Current me, ClaimRow before, HttpContext http)
    {
        var now = await conn.QuerySingleAsync<ClaimRow>(ClaimSql + " WHERE c.id = @id", new { id = before.Id }, tx);
        // What would stop a submission does not stop an approver's correction; the rest travels with the claim as before.
        var flags = (await PolicyEngine.Evaluate(conn, me.CompanyId, now.EmployeeId, now.Id, now.CategoryId, now.Amount, now.SpentOn, now.ReceiptCount > 0, now.Vendor, tx)).Where(f => f.Severity != "block").ToList();
        var over = PolicyEngine.OverLimit(flags) && now.EmployeeRole != Roles.SuperAdmin;
        var keeps = over && before.ExceptionAt is not null && now.Amount <= before.Amount;
        await conn.ExecuteAsync("""
            UPDATE claim SET policy_flags = @flags::jsonb, over_limit = @over,
                             exception_note = CASE WHEN @keeps THEN exception_note END,
                             exception_by = CASE WHEN @keeps THEN exception_by END,
                             exception_at = CASE WHEN @keeps THEN exception_at END
            WHERE id = @id
            """, new { id = now.Id, flags = JsonSerializer.Serialize(flags, JsonOpts), over, keeps }, tx);
        if (before.ExceptionAt is not null && !keeps)
            await Event(conn, tx, now.Id, me.UserId, "exception_cleared", over ? "The amount went up, so the exception no longer covers it." : "No longer above the limit.", http: http);
        return over && !keeps && !before.Held;
    }

    /// <summary>
    /// Mails the super admins that a claim above its limit is waiting, once the
    /// change is saved. Off the request, so nobody waits on the mail server; the
    /// list on their home screen is there whether or not mail is set up.
    /// </summary>
    public static void TellSuperAdmins(Db db, Mailer mailer, Guid claimId)
    {
        if (!mailer.CanSend) return;
        _ = Task.Run(async () =>
        {
            try
            {
                await using var conn = await db.Open();
                var claim = await conn.QuerySingleOrDefaultAsync<ClaimRow>(ClaimSql + " WHERE c.id = @claimId", new { claimId });
                if (claim is null || claim.Status != "submitted" || !claim.Held) return;
                var approvers = (await Approvals.Steps(conn, claimId)).Where(s => s.Status == "pending").Select(s => s.ApproverName).ToList();
                var people = await conn.QueryAsync<(string email, string full_name)>("""
                    SELECT u.email::text AS email, u.full_name FROM app_user u
                    WHERE u.company_id = (SELECT company_id FROM claim WHERE id = @claimId) AND u.role = 'super_admin' AND u.is_active AND u.id <> @employeeId
                    """, new { claimId, employeeId = claim.EmployeeId });
                var notice = new Mailer.OverLimitNotice(claim.Id, claim.ClaimNo, claim.Title, claim.EmployeeName, claim.Currency, claim.Amount, claim.CategoryName, claim.SpentOn, PolicyEngine.Limits(claim.PolicyFlags), approvers);
                foreach (var (email, name) in people) await mailer.SendOverLimit(email, name, notice);
            }
            catch (Exception ex)
            {
                mailer.Failed(ex, $"the over-limit alert for claim {claimId}");
            }
        });
    }

    /// <summary>Submits a claim. True when it is above a limit and so waits for the super admin, who is to be told once the change is saved (TellSuperAdmins).</summary>
    public static async Task<bool> Submit(NpgsqlConnection conn, NpgsqlTransaction tx, Current me, Guid id, HttpContext? http = null)
    {
        var claim = await conn.QuerySingleAsync<ClaimRow>(ClaimSql + " WHERE c.id = @id", new { id }, tx);
        if (claim.IsAllowance) throw ApiException.Conflict("allowance", "A daily allowance entry is not submitted; an administrator approves it again");
        if (claim.Status is not ("draft" or "rejected")) throw ApiException.Conflict("not_submittable", $"A {claim.Status} claim cannot be submitted");
        var flags = await PolicyEngine.Evaluate(conn, me.CompanyId, claim.EmployeeId, id, claim.CategoryId, claim.Amount, claim.SpentOn, claim.ReceiptCount > 0, claim.Vendor, tx);
        var blocking = flags.Where(f => f.Severity == "block").ToList();
        // The person submitting is not told about limits, here either.
        if (blocking.Count > 0) throw new ApiException(422, "policy_blocked", blocking[0].Message, new { flags = me.IsSuperAdmin ? flags : PolicyEngine.Veil(flags) });
        // Above a limit: it goes through its approvers as usual and then waits for the super admin. A super admin's own claims have nobody above them to ask.
        var over = PolicyEngine.OverLimit(flags) && claim.EmployeeRole != Roles.SuperAdmin;
        // The flags the person is told about: every one that is not about a limit.
        var told = over ? PolicyEngine.Veil(flags).Count : flags.Count;
        await conn.ExecuteAsync("""
            UPDATE claim SET status = 'submitted', submitted_at = now(), policy_flags = @flags::jsonb, over_limit = @over,
                             exception_note = NULL, exception_by = NULL, exception_at = NULL,
                             decided_by = NULL, decided_at = NULL, decision_note = NULL, updated_at = now()
            WHERE id = @id
            """, new { id, flags = JsonSerializer.Serialize(flags, JsonOpts), over }, tx);
        // Someone whose claims need no approval: it is approved here and now, and no approver ever sees it in their queue.
        if (await Approvals.IsAutomatic(conn, claim.EmployeeId, tx))
        {
            await conn.ExecuteAsync("DELETE FROM claim_approval WHERE claim_id = @id", new { id }, tx);
            await Event(conn, tx, id, me.UserId, "submitted", told == 0 ? null : $"{told} policy flag(s).", http: http);
            if (over)
            {
                // Not this one: it is above its limit, so it waits for the super admin like anybody's.
                await Audit.Log(conn, tx, http, me, "claim.submit", "claim", id, $"Submitted claim #{claim.ClaimNo} \"{claim.Title}\" for {claim.Amount:0.##}; above its limit, so it waits for the super admin", new { flags = flags.Count, levels = 0, over_limit = true });
                return true;
            }
            await Approvals.ApproveAutomatically(conn, tx, claimId: id);
            await Audit.Log(conn, tx, http, me, "claim.submit", "claim", id, $"Submitted claim #{claim.ClaimNo} \"{claim.Title}\" for {claim.Amount:0.##}; approved automatically", new { flags = flags.Count, levels = 0, automatic = true });
            return false;
        }
        // The claim takes its own copy of the person's approvers, in order. With none, it waits for a super admin, if there is another one.
        var levels = await Approvals.Start(conn, tx, id, claim.EmployeeId);
        if (levels == 0 && !await conn.ExecuteScalarAsync<bool>(
                "SELECT EXISTS(SELECT 1 FROM app_user WHERE company_id = @companyId AND role = 'super_admin' AND is_active AND id <> @employeeId)", new { companyId = me.CompanyId, employeeId = claim.EmployeeId }, tx))
            throw ApiException.Conflict("no_approver", "Nobody is set to approve your claims yet. Approvers are named under People; ask an administrator if you cannot change yours.");
        var first = levels == 0 ? null : await conn.ExecuteScalarAsync<string?>(
            "SELECT a.full_name FROM claim_approval s JOIN app_user a ON a.id = s.approver_id WHERE s.claim_id = @id AND s.level = 1", new { id }, tx);
        var notes = new[] { first is null ? null : levels == 1 ? $"Goes to {first}." : $"Goes to {first} first; {levels} approvals in all.", told == 0 ? null : $"{told} policy flag(s)." };
        var said = string.Join(" ", notes.Where(n => n is not null));
        await Event(conn, tx, id, me.UserId, "submitted", said.Length == 0 ? null : said, http: http);
        await Audit.Log(conn, tx, http, me, "claim.submit", "claim", id, $"Submitted claim #{claim.ClaimNo} \"{claim.Title}\" for {claim.Amount:0.##}{(over ? "; above its limit" : "")}", new { flags = flags.Count, levels, over_limit = over });
        return over;
    }

    private static readonly JsonSerializerOptions JsonOpts = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };

    /// <summary>One line of a claim's history. details says what exactly changed; http, when given, records where the action came from.</summary>
    public static Task Event(NpgsqlConnection conn, NpgsqlTransaction? tx, Guid claimId, Guid actorId, string action, string? note, object? details = null, HttpContext? http = null)
        => conn.ExecuteAsync("INSERT INTO claim_event(claim_id, actor_id, action, note, details, ip) VALUES (@claimId, @actorId, @action, @note, @details::jsonb, @ip)",
            new { claimId, actorId, action, note, details = JsonSerializer.Serialize(details ?? new { }, JsonOpts), ip = Audit.ClientIp(http) }, tx);

    private static Task SaveMeal(NpgsqlConnection conn, NpgsqlTransaction tx, Guid claimId, MealOf meal)
        => conn.ExecuteAsync("UPDATE claim SET meal_kind = @kind, meal_people = @people::jsonb, meal_pax = @pax WHERE id = @claimId", new { claimId, kind = meal.Kind, people = meal.PeopleJson, pax = meal.Pax }, tx);

    /// <summary>What saving this input would change on the claim, in words: each field with its value before and after.</summary>
    private static async Task<List<Change>> Changes(NpgsqlConnection conn, NpgsqlTransaction tx, ClaimRow before, ClaimInput input, MealOf meal)
    {
        var list = new List<Change>();
        static string? Blank(string? s) => string.IsNullOrWhiteSpace(s) ? null : s.Trim();
        void Add(string field, string label, string? from, string? to)
        {
            if (Blank(from) != Blank(to)) list.Add(new(field, label, Blank(from), Blank(to)));
        }
        static string Money(decimal amount) => amount.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture);
        static string Day(DateOnly d) => d.ToString("d MMM yyyy", System.Globalization.CultureInfo.InvariantCulture);
        static string Count(int n, string word) => n == 1 ? $"1 {word}" : $"{n} {word}s";

        Add("title", "Title", before.Title, input.Title);
        Add("category", "Category", before.CategoryName, input.CategoryId is null ? null : await conn.ExecuteScalarAsync<string?>("SELECT name FROM category WHERE id = @id", new { id = input.CategoryId }, tx));
        Add("vendor", "Vendor", before.Vendor, input.Vendor);
        Add("spent_on", "Date", Day(before.SpentOn), Day(input.SpentOn));
        Add("amount", "Amount", Money(before.Amount), Money(input.Amount));
        Add("tax_amount", "Tax", Money(before.TaxAmount), Money(input.TaxAmount ?? 0));
        if (input.Currency is { } currency) Add("currency", "Currency", before.Currency, currency.ToUpperInvariant());
        Add("notes", "Notes", before.Notes, input.Notes);
        Add("meal", "Meal", before.Meal.Words, meal.Words);

        var linesBefore = (await conn.QueryAsync<LineRow>("SELECT id, description, quantity, unit_price, amount FROM claim_line WHERE claim_id = @id ORDER BY sort_order", new { id = before.Id }, tx)).ToList();
        var linesAfter = input.Lines ?? [];
        static string Key(string description, decimal quantity, decimal? unit, decimal amount) => FormattableString.Invariant($"{description.Trim()}|{quantity:0.###}|{unit:0.##}|{amount:0.##}");
        if (!linesBefore.Select(l => Key(l.Description, l.Quantity, l.UnitPrice, l.Amount)).SequenceEqual(linesAfter.Select(l => Key(l.Description, l.Quantity ?? 1, l.UnitPrice, l.Amount))))
            list.Add(new("lines", "Line items", $"{Count(linesBefore.Count, "item")}, {Money(linesBefore.Sum(l => l.Amount))}", $"{Count(linesAfter.Count, "item")}, {Money(linesAfter.Sum(l => l.Amount))}"));

        var receiptsBefore = (await conn.QueryAsync<Guid>("SELECT id FROM receipt WHERE claim_id = @id", new { id = before.Id }, tx)).ToHashSet();
        var receiptsAfter = (input.ReceiptIds ?? []).ToHashSet();
        if (!receiptsBefore.SetEquals(receiptsAfter))
        {
            var added = receiptsAfter.Except(receiptsBefore).Count();
            var removed = receiptsBefore.Except(receiptsAfter).Count();
            var how = string.Join(", ", new[] { added > 0 ? $"{added} added" : null, removed > 0 ? $"{removed} removed" : null }.Where(x => x is not null));
            list.Add(new("receipts", "Receipts", Count(receiptsBefore.Count, "receipt"), $"{Count(receiptsAfter.Count, "receipt")} ({how})"));
        }
        return list;
    }

    /// <summary>Loads a claim the caller may see: their own, one they are an approver of (at any level), or any (admins).</summary>
    public static async Task<ClaimRow> Load(NpgsqlConnection conn, Current me, Guid id, NpgsqlTransaction? tx = null, bool forUpdate = false)
    {
        var claim = await conn.QuerySingleOrDefaultAsync<ClaimRow>(ClaimSql + " WHERE c.id = @id AND c.company_id = @companyId" + (forUpdate ? " FOR UPDATE OF c" : ""), new { id, companyId = me.CompanyId }, tx)
            ?? throw ApiException.NotFound("Claim");
        if (claim.EmployeeId == me.UserId || me.SeesAllClaims) return claim;
        if (me.IsApprover && claim.Status != "draft"
            && await conn.ExecuteScalarAsync<bool>("SELECT EXISTS(SELECT 1 FROM claim_approval s WHERE s.claim_id = @id AND s.approver_id = @userId)", new { id, userId = me.UserId }, tx)) return claim;
        throw ApiException.Forbidden();
    }

    public static async Task<object> Detail(NpgsqlConnection conn, Current me, ClaimRow claim)
    {
        var own = claim.EmployeeId == me.UserId;
        var veiled = Veiled(me, claim);
        // A daily allowance entry is nobody's to edit, submit or delete; an administrator un-approves the day or approves it again.
        var ownEditable = own && !claim.IsAllowance && (claim.Status is "draft" or "rejected");
        var decides = claim.Open && me.MayDecide(claim.EmployeeId, claim.WaitingOn);
        var rules = MayRuleOnAllowance(me, claim);
        var lines = await conn.QueryAsync<LineRow>("SELECT id, description, quantity, unit_price, amount FROM claim_line WHERE claim_id = @id ORDER BY sort_order", new { id = claim.Id });
        var receipts = await conn.QueryAsync<ReceiptEndpoints.ReceiptRow>(ReceiptEndpoints.ReceiptSql + " WHERE claim_id = @id ORDER BY created_at", new { id = claim.Id });
        var approvals = await Approvals.Steps(conn, claim.Id);
        var events = await conn.QueryAsync<EventRow>("SELECT ev.id, ev.action, ev.note, a.full_name AS actor_name, ev.created_at, ev.details::text AS details, ev.ip FROM claim_event ev LEFT JOIN app_user a ON a.id = ev.actor_id WHERE ev.claim_id = @id ORDER BY ev.created_at, (ev.action <> 'created'), (ev.action IN ('approved', 'offsite_approved'))", new { id = claim.Id });
        var comments = (await conn.QueryAsync<CommentRow>("""
            SELECT m.id, m.author_id, a.full_name AS author_name, a.role::text AS author_role, (m.author_id = @employeeId) AS by_claimant,
                   EXISTS(SELECT 1 FROM claim_approval s WHERE s.claim_id = m.claim_id AND s.approver_id = m.author_id) AS by_approver,
                   m.body, m.receipt_id, m.parent_id, m.created_at
            FROM claim_comment m JOIN app_user a ON a.id = m.author_id
            WHERE m.claim_id = @id ORDER BY m.created_at, m.id
            """, new { id = claim.Id, employeeId = claim.EmployeeId })).ToList();
        // Opening the claim is reading its comments: what arrived since the last look is marked new this once.
        var seen = await conn.ExecuteScalarAsync<DateTime?>("SELECT seen_at FROM claim_comment_seen WHERE claim_id = @id AND user_id = @userId", new { id = claim.Id, userId = me.UserId });
        await conn.ExecuteAsync("""
            INSERT INTO claim_comment_seen(claim_id, user_id) VALUES (@id, @userId)
            ON CONFLICT (claim_id, user_id) DO UPDATE SET seen_at = now()
            """, new { id = claim.Id, userId = me.UserId });
        return new
        {
            claim = Shape(claim, new Talk(comments.Count, 0), veiled),
            lines,
            receipts = receipts.Select(ReceiptEndpoints.Shape),
            // Each level in order: whose it is and what they decided. On a rejected claim the levels after the rejection were never reached.
            approvals = approvals.Select(s => new
            {
                level = s.Level, approver_id = s.ApproverId, approver_name = s.ApproverName, status = s.Status,
                decided_by_name = s.DecidedBy is { } by && by != s.ApproverId ? s.DecidedByName : null, decided_at = s.DecidedAt, note = s.Note,
            }),
            comments = comments.Select(m => new
            {
                id = m.Id, author_id = m.AuthorId, author_name = m.AuthorName,
                // Who is speaking, as it matters here: whoever filed the claim, one of its approvers, or an administrator looking in.
                author_tag = m.ByClaimant ? "submitter" : m.ByApprover ? "approver" : m.AuthorRole is Roles.Admin or Roles.SuperAdmin ? "admin" : "viewer",
                mine = m.AuthorId == me.UserId, body = m.Body, receipt_id = m.ReceiptId, parent_id = m.ParentId, created_at = m.CreatedAt,
                is_new = m.AuthorId != me.UserId && (seen is null || m.CreatedAt > seen),
            }),
            // The claim's whole history. Where an action came from is for administrators only.
            events = events.Where(e => !veiled || !VeiledEvents.Contains(e.Action)).Select(e => new
            {
                id = e.Id, action = e.Action, note = e.Note, actor_name = e.ActorName, created_at = e.CreatedAt,
                details = JsonDocument.Parse(e.Details).RootElement.Clone(), ip = me.IsReviewer ? e.Ip : null,
            }),
            permissions = new
            {
                can_edit = ownEditable || (decides && !claim.IsAllowance),
                can_submit = ownEditable,
                can_withdraw = own && claim.Status == "submitted" && !claim.IsAllowance,
                can_delete = ownEditable,
                can_decide = decides,
                // A claim above its limit: the super admin may allow it as an exception at any point. And when their
                // approval would be the last one it needs, approving it is allowing it, so it needs the reason.
                can_allow_exception = me.IsSuperAdmin && !own && claim.Status == "submitted" && claim.Held,
                approve_needs_reason = decides && me.IsSuperAdmin && claim.Status == "submitted" && claim.Held && Approvals.IsLast(approvals, me.UserId),
                can_comment = true,
                can_unapprove = rules && claim.Status == "approved",
                can_reapprove = rules && claim.Status == "rejected" && claim.AmountHome is not null,
            },
        };
    }
}

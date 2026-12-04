using Dapper;
using Microsoft.AspNetCore.Identity;
using SnapClaim.Api.Data;

namespace SnapClaim.Api.Auth;

/// <summary>
/// Creates the company and the first admin when the user table is empty, so a
/// fresh deployment can be signed into without touching the database by hand.
/// With SNAPCLAIM_SEED_DEV=true also creates a director, a manager and two
/// employees: one approved by the manager and then the director, one by the
/// manager alone.
/// </summary>
public sealed class Bootstrap(Db db, SnapClaimOptions options, ILogger<Bootstrap> log)
{
    public static readonly PasswordHasher<object> Hasher = new();
    public static string Hash(string password) => Hasher.HashPassword(new object(), password);
    public static bool Verify(string hash, string password)
        => Hasher.VerifyHashedPassword(new object(), hash, password) != PasswordVerificationResult.Failed;

    public async Task RunAsync(CancellationToken ct)
    {
        await using var conn = await db.Open(ct);
        var users = await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM app_user");
        if (users > 0) return;

        var companyId = await conn.ExecuteScalarAsync<Guid?>("SELECT id FROM company ORDER BY created_at LIMIT 1")
            ?? await conn.ExecuteScalarAsync<Guid>("INSERT INTO company(name) VALUES (@name) RETURNING id", new { name = options.BootstrapCompanyName });

        // A company created here (not by the seed) still needs categories and a default policy.
        if (await conn.ExecuteScalarAsync<int>("SELECT count(*) FROM category WHERE company_id = @companyId", new { companyId }) == 0)
        {
            await conn.ExecuteAsync("""
                INSERT INTO category(company_id, code, name, icon, sort_order) VALUES
                  (@companyId, 'travel', 'Travel & tickets', 'airplane', 10),
                  (@companyId, 'fuel', 'Fuel & mileage', 'fuel', 20),
                  (@companyId, 'meals', 'Meals', 'restaurant', 30),
                  (@companyId, 'accommodation', 'Accommodation', 'hotel', 40),
                  (@companyId, 'supplies', 'Office supplies', 'cart', 50),
                  (@companyId, 'communication', 'Phone & internet', 'phone', 60),
                  (@companyId, 'software', 'Software & subscriptions', 'laptop', 70),
                  (@companyId, 'client', 'Client entertainment', 'people', 80),
                  (@companyId, 'other', 'Other', 'receipt', 90);
                INSERT INTO policy_rule(company_id, category_id, receipt_required_above, max_days_to_submit, notes)
                VALUES (@companyId, NULL, 500, 30, 'Default company policy');
                """, new { companyId });
        }

        // approvers: who approves this person's claims, in order.
        async Task<Guid> Add(string email, string name, string role, string password, Guid[]? approvers = null, string? code = null, string? dept = null)
        {
            var id = await conn.ExecuteScalarAsync<Guid>(
                "INSERT INTO app_user(company_id, email, full_name, employee_code, department, password_hash, role, manager_id) VALUES (@companyId, @email, @name, @code, @dept, @hash, @role::user_role, @managerId) RETURNING id",
                new { companyId, email, name, code, dept, hash = Hash(password), role, managerId = approvers is { Length: > 0 } ? approvers[0] : (Guid?)null });
            for (var i = 0; i < (approvers?.Length ?? 0); i++)
                await conn.ExecuteAsync("INSERT INTO approver_step(employee_id, level, approver_id) VALUES (@id, @level, @approverId)", new { id, level = i + 1, approverId = approvers![i] });
            return id;
        }

        var admin = await Add(options.BootstrapAdminEmail, "Administrator", Roles.SuperAdmin, options.BootstrapAdminPassword, code: "ADM01", dept: "Administration");
        // Nobody is above the first super admin to approve their claims, so theirs need no approval.
        await conn.ExecuteAsync("UPDATE app_user SET auto_approve = true WHERE id = @admin", new { admin });
        log.LogWarning("Bootstrapped admin {Email}. Change the password after first sign-in.", options.BootstrapAdminEmail);

        if (!options.SeedDev) return;
        var director = await Add("director@snapclaim.local", "Meera Admin", Roles.Admin, "Director123!", code: "DIR01", dept: "Finance");
        var manager = await Add("manager@snapclaim.local", "Priya Approver", Roles.Approver, "Manager123!", [director], "MGR01", "Sales");
        await Add("ravi@snapclaim.local", "Ravi Kumar", Roles.Employee, "Employee123!", [manager, director], "EMP01", "Sales");
        await Add("anita@snapclaim.local", "Anita Sharma", Roles.Employee, "Employee123!", [manager], "EMP02", "Sales");
        log.LogWarning("Dev users seeded: director@ / manager@ / ravi@ / anita@snapclaim.local");
    }
}

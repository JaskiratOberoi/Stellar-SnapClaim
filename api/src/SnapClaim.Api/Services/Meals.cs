using System.Text.Json;
using Dapper;
using Npgsql;

namespace SnapClaim.Api.Services;

/// <summary>Someone at a meal: a colleague (with their id) or a name typed in.</summary>
public sealed record MealPerson(Guid? Id, string? Name);

/// <summary>
/// Who a meal was with. A claim in the Meals category can be a team meal, which
/// names at least one other employee who was there, or a client meal, which
/// gives the number of client guests, their names, or both. Anything else is a
/// meal of one's own and has no company to record.
/// </summary>
public sealed record MealOf(string? Kind, List<MealPerson> People, int? Pax)
{
    public const string Category = "meals";
    public const int MostPeople = 30;
    public static readonly MealOf None = new(null, [], null);
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower, PropertyNameCaseInsensitive = true };

    public string PeopleJson => JsonSerializer.Serialize(People, Json);

    /// <summary>"Team meal with Ravi Kumar, Anita Sharma" or "Client meal, 3 guests: Mr Rao". Null for a meal of one's own.</summary>
    public string? Words => Kind switch
    {
        "team" => $"Team meal with {string.Join(", ", People.Select(p => p.Name))}",
        "client" => "Client meal" + (Pax is { } n ? $", {n} guest{(n == 1 ? "" : "s")}" : "") + (People.Count > 0 ? $": {string.Join(", ", People.Select(p => p.Name))}" : ""),
        _ => null,
    };

    /// <summary>As it is stored on the claim.</summary>
    public static MealOf Read(string? kind, string? peopleJson, int? pax)
        => kind is null ? None : new(kind, JsonSerializer.Deserialize<List<MealPerson>>(peopleJson ?? "[]", Json) ?? [], pax);

    /// <summary>
    /// Checks what the form sent and settles it: colleagues are looked up so their
    /// names are the company's own, and the rules are held to. Throws with a line
    /// the person can act on when a team meal names nobody else, or a client meal
    /// gives neither a count nor a name.
    /// </summary>
    public static async Task<MealOf> From(NpgsqlConnection conn, NpgsqlTransaction tx, Guid companyId, Guid claimantId, Guid? categoryId, string? kindAsked, List<MealPerson>? peopleAsked, int? pax)
    {
        var kind = kindAsked?.Trim().ToLowerInvariant();
        if (string.IsNullOrEmpty(kind) || kind == "self") return None;
        if (kind is not ("team" or "client")) throw ApiException.Validation("meal_kind must be team or client");
        var code = categoryId is null ? null : await conn.ExecuteScalarAsync<string?>("SELECT code FROM category WHERE id = @categoryId AND company_id = @companyId", new { categoryId, companyId }, tx);
        if (code != Category) return None;

        var asked = peopleAsked ?? [];
        if (asked.Count > MostPeople) throw ApiException.Validation($"At most {MostPeople} names");
        var typed = asked.Where(p => p.Id is null).Select(p => p.Name?.Trim() ?? "").Where(n => n.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (typed.Any(n => n.Length > 80)) throw ApiException.Validation("Keep each name under 80 characters");

        if (kind == "team")
        {
            // The claimant was there, of course; a team meal is one with somebody else as well.
            var ids = asked.Where(p => p.Id is not null).Select(p => p.Id!.Value).Where(id => id != claimantId).Distinct().ToArray();
            var known = (await conn.QueryAsync<(Guid id, string name)>("SELECT id, full_name FROM app_user WHERE id = ANY(@ids) AND company_id = @companyId", new { ids, companyId }, tx)).ToDictionary(p => p.id, p => p.name);
            if (ids.Any(id => !known.ContainsKey(id))) throw ApiException.Validation("One of the people named is not in the company");
            var people = ids.Select(id => new MealPerson(id, known[id])).Concat(typed.Select(n => new MealPerson(null, n))).ToList();
            if (people.Count == 0) throw ApiException.Validation("A team meal needs the name of at least one other employee who was there");
            return new("team", people, null);
        }

        if (pax is < 1 or > 500) throw ApiException.Validation("The number of client guests must be between 1 and 500");
        if (pax is null && typed.Count == 0) throw ApiException.Validation("A client meal needs the number of client guests, or their names");
        return new("client", typed.Select(n => new MealPerson(null, n)).ToList(), pax);
    }
}

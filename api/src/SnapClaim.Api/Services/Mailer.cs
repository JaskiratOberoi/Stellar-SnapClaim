using System.Net;
using System.Net.Mail;
using System.Text;

namespace SnapClaim.Api.Services;

/// <summary>
/// Outgoing mail over SMTP, for the two messages the app sends: a password
/// reset link, and a person's month of approved claims for the accounts
/// mailbox. Off unless SNAPCLAIM_SMTP_HOST and a From address are set; with it
/// off, a forgotten password goes to the person's administrators instead and
/// "Send to accounts" says mail is not set up.
/// </summary>
public sealed class Mailer(SnapClaimOptions options, ILogger<Mailer> log)
{
    /// <summary>Mail can leave the building.</summary>
    public bool CanSend => options.SmtpHost.Length > 0 && options.SmtpFrom.Length > 0;

    /// <summary>Reset links can be mailed: that also needs the site's own address to link to.</summary>
    public bool Enabled => CanSend && options.PublicUrl.Length > 0;

    /// <summary>Sends without making the caller wait, so the response time says nothing about whether the address exists.</summary>
    public void SendResetLinkInBackground(string to, string name, string token, string company)
        => _ = Task.Run(() => SendResetLink(to, name, token, company));

    public async Task<bool> SendResetLink(string to, string name, string token, string company)
    {
        var link = $"{options.PublicUrl}/reset-password?token={Uri.EscapeDataString(token)}";
        var first = name.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "there";
        var text = $"""
            Hello {first},

            Someone asked to reset the password for your SnapClaim account at {company}. If that was you, open this link and choose a new one:

            {link}

            The link works once, for 30 minutes. If you did not ask for this, ignore this message and your password stays as it is.

            SnapClaim
            """;
        var html = $"""
            <!doctype html>
            <html><body style="margin:0;padding:32px 16px;background:#F6F4EF;font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#242321;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#FBFAF7;border:1px solid #E5E1D9;border-radius:20px;">
                  <tr><td style="padding:32px;">
                    <p style="margin:0 0 20px;font-family:Georgia,'Times New Roman',serif;font-size:22px;">SnapClaim</p>
                    <h1 style="margin:0 0 12px;font-family:Georgia,'Times New Roman',serif;font-weight:400;font-size:28px;line-height:36px;">Choose a new password</h1>
                    <p style="margin:0 0 24px;font-size:16px;line-height:24px;color:#6B675F;">Hello {WebUtility.HtmlEncode(first)}, someone asked to reset the password for your SnapClaim account at {WebUtility.HtmlEncode(company)}. If that was you, the button below takes you there.</p>
                    <p style="margin:0 0 24px;"><a href="{WebUtility.HtmlEncode(link)}" style="display:inline-block;background:#718B78;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:15px;padding:12px 24px;border-radius:999px;">Reset my password</a></p>
                    <p style="margin:0;font-size:14px;line-height:20px;color:#6B675F;">The link works once, for 30 minutes. If you did not ask for this, ignore this message and your password stays as it is.</p>
                  </td></tr>
                </table>
              </td></tr></table>
            </body></html>
            """;
        return await Send(to, name, "Reset your SnapClaim password", text, html);
    }

    /// <summary>A file that travels with a message.</summary>
    public sealed record MailFile(string Name, string ContentType, byte[] Bytes);

    /// <summary>Sends one message, plain text with an HTML alternative, and any files. False (and a log line) when the server refuses it.</summary>
    public async Task<bool> Send(string to, string name, string subject, string text, string html, MailAddress? replyTo = null, IReadOnlyList<MailFile>? files = null)
    {
        var streams = new List<MemoryStream>();
        try
        {
            using var message = new MailMessage
            {
                From = new MailAddress(options.SmtpFrom, "SnapClaim"),
                Subject = subject,
                SubjectEncoding = Encoding.UTF8,
                Body = text,
                BodyEncoding = Encoding.UTF8,
                IsBodyHtml = false,
            };
            message.To.Add(new MailAddress(to, name));
            if (replyTo is not null) message.ReplyToList.Add(replyTo);
            message.AlternateViews.Add(AlternateView.CreateAlternateViewFromString(html, Encoding.UTF8, "text/html"));
            foreach (var file in files ?? [])
            {
                var stream = new MemoryStream(file.Bytes, writable: false);
                streams.Add(stream);
                message.Attachments.Add(new Attachment(stream, file.Name, file.ContentType));
            }
            using var smtp = new SmtpClient(options.SmtpHost, options.SmtpPort) { EnableSsl = options.SmtpTls, Timeout = 20_000 };
            if (options.SmtpUser.Length > 0) smtp.Credentials = new NetworkCredential(options.SmtpUser, options.SmtpPassword);
            // Files can take a while to upload; give up after three minutes rather than hang the request.
            using var patience = new CancellationTokenSource(TimeSpan.FromMinutes(files is { Count: > 0 } ? 3 : 1));
            await smtp.SendMailAsync(message, patience.Token);
            log.LogInformation("Sent \"{Subject}\" to {To} with {Files} file(s), {Bytes} bytes", subject, to, files?.Count ?? 0, files?.Sum(f => (long)f.Bytes.Length) ?? 0);
            return true;
        }
        catch (Exception ex)
        {
            log.LogError(ex, "Could not send \"{Subject}\" to {To} through {Host}:{Port}", subject, to, options.SmtpHost, options.SmtpPort);
            return false;
        }
        finally
        {
            foreach (var stream in streams) stream.Dispose();
        }
    }
}

import { formatRange } from "./time";

export interface MailEnv {
  APP_NAME: string;
  MAIL_FROM: string;
  RESEND_API_KEY?: string;
}

/** Sends through Resend. Does nothing (and returns false) when no API key is configured. */
export async function sendEmail(env: MailEnv, to: string, subject: string, text: string): Promise<boolean> {
  if (!env.RESEND_API_KEY) return false;
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
    if (!res.ok) console.error("Resend error", res.status);
    return res.ok;
  } catch (e) {
    console.error("Resend request failed", e instanceof Error ? e.message : "unknown error");
    return false;
  }
}

export function verifyEmail(opts: { title: string; name: string; verifyUrl: string; cancelUrl: string }): { subject: string; text: string } {
  return {
    subject: `Confirm your email for ${opts.title}`,
    text: [
      `Hi ${opts.name},`,
      "",
      `Confirm this email address to get a confirmation and any reminder for "${opts.title}":`,
      opts.verifyUrl,
      "",
      "Can't make it? Cancel here so someone else can take it:",
      opts.cancelUrl,
    ].join("\n"),
  };
}

export function confirmationEmail(opts: {
  title: string;
  name: string;
  start: number;
  end: number;
  tz: string;
  cancelUrl: string | null;
}): { subject: string; text: string } {
  const when = formatRange(opts.start, opts.end, opts.tz);
  const lines = [`Hi ${opts.name},`, "", `You're signed up for "${opts.title}":`, when];
  if (opts.cancelUrl) lines.push("", "Can't make it? Cancel here so someone else can take it:", opts.cancelUrl);
  else lines.push("", "To cancel, use the cancel link from the email that asked you to confirm this address, or open the sheet on the device you used to sign up.");
  return { subject: `You're signed up: ${when}`, text: lines.join("\n") };
}

export function reminderEmail(opts: {
  title: string;
  name: string;
  start: number;
  end: number;
  tz: string;
  cancelUrl: string | null;
}): { subject: string; text: string } {
  const when = formatRange(opts.start, opts.end, opts.tz);
  const lines = [`Hi ${opts.name},`, "", `A reminder about your shift for "${opts.title}":`, when];
  lines.push("", "To cancel, use the cancel link from your sign-up email, or open the sheet on the device you used.");
  return { subject: `Reminder: ${when}`, text: lines.join("\n") };
}

export function recoveryEmail(opts: { title: string; adminUrl: string }): { subject: string; text: string } {
  return {
    subject: `Admin link for ${opts.title}`,
    text: [
      `This is the admin link for "${opts.title}".`,
      "",
      "Anyone with this link can see sign-ups, clear a shift, or delete the sheet. Keep it private.",
      "",
      opts.adminUrl,
    ].join("\n"),
  };
}

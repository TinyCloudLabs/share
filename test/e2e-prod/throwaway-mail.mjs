// NOT FOR MERGE. A public throwaway mailbox (temp-mail.io) for the recipient, only until QA mail takes the
// OpenCredentials code mail (tinycloud-dev-sam#430). It has the shape of a QA mail inbox, so qa-mail.mjs's
// waitForMail and seenMail read it. Nothing here prints the address, the code or the token.
const API = "https://api.internal.temp-mail.io/api/v3/email";

const call = (path, init = {}) => fetch(`${API}${path}`, { signal: AbortSignal.timeout(15_000), headers: { "content-type": "application/json" }, ...init });

export async function createThrowawayInbox() {
  const response = await call("/new", { method: "POST", body: JSON.stringify({ min_name_length: 12, max_name_length: 12 }) });
  if (!response.ok) throw new Error(`the throwaway mailbox was refused (HTTP ${response.status})`);
  const { email, token } = await response.json();
  return {
    address: email,
    messages: [],
    async collect() {
      const list = await call(`/${email}/messages`).then((reply) => (reply.ok ? reply.json() : undefined)).catch(() => undefined);
      if (!Array.isArray(list)) return false;
      this.messages = list.map((mail) => ({ id: mail.id, subject: mail.subject ?? "", from: mail.from ?? "", createdAt: mail.created_at, text: mail.body_text ?? "" }));
      return true;
    },
    remove: () => call(`/${email}`, { method: "DELETE", body: JSON.stringify({ token }) }).then((reply) => reply.ok).catch(() => false),
  };
}

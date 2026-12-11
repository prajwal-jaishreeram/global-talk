import { z } from "zod";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import {
  normalizeE164,
  parseForwardConfig,
  parseForwardRecipients,
  serializeForwardRecipients,
  getRecipientsForEvent,
  type ForwardRecipient,
  type SenderRule,
} from "@/lib/forwarding";
import { getRateForNumber } from "@/lib/rates";

const TELNYX_BASE = "https://api.telnyx.com/v2";
const TELNYX_MESSAGING_PROFILE_ID = "4001a146-07f5-42a5-886b-50ca50fe578b";
const NUMBER_PRICE_MARKUP = 1.95;

function telnyxKey(): string {
  const key = process.env.TELNYX_API_KEY;
  if (!key) throw new Error("Voice/SMS provider API key is not configured on the server.");
  return key;
}

async function sendTelnyxSms(from: string, to: string, text: string): Promise<string | null> {
  let sender = to.startsWith("+91") ? "Ringringa" : from;
  const postSms = (fromValue: string) =>
    fetch(`${TELNYX_BASE}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${telnyxKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: fromValue,
        to,
        text,
        messaging_profile_id: TELNYX_MESSAGING_PROFILE_ID,
      }),
    });

  let res = await postSms(sender);
  if (!res.ok && sender !== "Ringringa") {
    sender = "Ringringa";
    res = await postSms(sender);
  }

  const json = (await res.json()) as {
    data?: { id?: string };
    errors?: Array<{ detail?: string; title?: string }>;
  };
  if (!res.ok) {
    const detail =
      json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`;
    throw new Error(detail);
  }
  return json.data?.id ?? null;
}

type ToolContext = {
  userId: string;
  origin?: string;
};

type ToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  execute: (args: unknown, userId: string, ctx: ToolContext) => Promise<unknown>;
};

const TOOLS: ToolDefinition[] = [
  {
    name: "get_account_summary",
    description:
      "Get the user's Ring Ringa profile summary, including email, name, credit balance (USD), and auto-topup status.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_args, userId) => {
      const { data, error } = await supabaseAdmin
        .from("profiles")
        .select("id, email, full_name, credit_balance, auto_topup_active, created_at")
        .eq("id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      return { profile: data };
    },
  },
  {
    name: "get_call_rate",
    description:
      "Look up the retail per-minute calling rate (USD/min) and detected country/destination type for an E.164 phone number.",
    inputSchema: {
      type: "object",
      properties: {
        phone_number: {
          type: "string",
          description: "Destination phone number in E.164 format, e.g. +14155552671 or +919876543210",
        },
      },
      required: ["phone_number"],
      additionalProperties: false,
    },
    execute: async (args) => {
      const { phone_number } = z.object({ phone_number: z.string().min(4) }).parse(args);
      const normalized = normalizeE164(phone_number);
      return {
        phone_number: normalized,
        ...getRateForNumber(normalized),
      };
    },
  },
  {
    name: "list_phone_numbers",
    description:
      "List all Ring Ringa phone numbers owned by the user, including monthly cost, status, and SMS forwarding configuration.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_args, userId) => {
      const { data, error } = await (supabaseAdmin as any)
        .from("phone_numbers")
        .select(
          "id, phone_number, country_code, monthly_cost, status, forward_to_number, forward_sms_enabled, created_at",
        )
        .eq("user_id", userId)
        .neq("status", "pending_payment")
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      const rows = (data ?? []) as Array<{
        id: string;
        phone_number: string;
        country_code: string | null;
        monthly_cost: number;
        status: string;
        forward_to_number: string | null;
        forward_sms_enabled: boolean;
        created_at: string;
      }>;
      return {
        numbers: rows.map((row) => ({
          ...row,
          forwarding_config: row.forward_to_number
            ? parseForwardConfig(row.forward_to_number)
            : null,
        })),
      };
    },
  },
  {
    name: "search_available_numbers",
    description:
      "Search available phone numbers by country and optional area code (read-only; purchasing phone numbers is disabled for AI).",
    inputSchema: {
      type: "object",
      properties: {
        country: {
          type: "string",
          description: "2-letter ISO country code, e.g. US, GB, CA",
        },
        area_code: {
          type: "string",
          description: "Optional area code / national destination code, e.g. 415",
        },
        limit: {
          type: "number",
          description: "Max results (1-30, default 10)",
        },
      },
      required: ["country"],
      additionalProperties: false,
    },
    execute: async (args) => {
      const parsed = z
        .object({
          country: z.string().trim().min(2).max(2),
          area_code: z.string().optional(),
          limit: z.number().int().min(1).max(30).optional(),
        })
        .parse(args);

      const country = parsed.country.toUpperCase();
      const areaCode = parsed.area_code?.replace(/\D/g, "").trim() || null;
      const limit = parsed.limit ?? 10;

      const params = new URLSearchParams();
      params.set("filter[country_code]", country);
      params.set("filter[features][]", "voice");
      params.set("filter[limit]", String(limit));
      params.set("filter[best_effort]", "false");
      if (areaCode) params.set("filter[national_destination_code]", areaCode);

      const res = await fetch(`${TELNYX_BASE}/available_phone_numbers?${params.toString()}`, {
        headers: { Authorization: `Bearer ${telnyxKey()}` },
      });
      const json = (await res.json()) as {
        data?: Array<{
          phone_number: string;
          region_information?: Array<{ region_type: string; region_name: string }>;
          cost_information?: { monthly_cost?: string; currency?: string };
        }>;
        errors?: Array<{ detail?: string; title?: string }>;
      };
      if (!res.ok) {
        throw new Error(
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`,
        );
      }
      return {
        purchasing_enabled: false,
        numbers: (json.data ?? []).map((n) => {
          const wholesale = Number(n.cost_information?.monthly_cost ?? 1);
          return {
            phone_number: n.phone_number,
            monthly_cost: Math.round(wholesale * NUMBER_PRICE_MARKUP * 100) / 100,
            currency: n.cost_information?.currency ?? "USD",
            region:
              n.region_information?.find((r) => r.region_type === "rate_center")?.region_name ??
              n.region_information?.[0]?.region_name ??
              null,
          };
        }),
      };
    },
  },
  {
    name: "update_phone_number_forwarding",
    description:
      "Enable/disable SMS auto-forwarding and configure forwarding recipients or sender rules for one of the user's owned phone numbers.",
    inputSchema: {
      type: "object",
      properties: {
        phone_number_id: {
          type: "string",
          description: "UUID of the owned phone_numbers row (from list_phone_numbers)",
        },
        forward_sms_enabled: { type: "boolean" },
        mode: {
          type: "string",
          enum: ["both", "receive"],
          description: "Forward both inbound/outbound or only inbound messages (default: both)",
        },
        recipients: {
          type: "array",
          items: {
            type: "object",
            properties: {
              number: { type: "string", description: "E.164 phone number" },
              name: { type: "string" },
              group: { type: "string" },
              messageType: { type: "string", enum: ["all", "inbound", "outbound", "otp_only"] },
              enabled: { type: "boolean" },
            },
            required: ["number"],
          },
        },
        forward_to_numbers: {
          type: "array",
          items: { type: "string" },
          description: "Simple list of E.164 numbers if not passing full recipients objects",
        },
        sender_rules: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              fromNumber: { type: "string" },
              forwardToNumber: { type: "string" },
              label: { type: "string" },
              enabled: { type: "boolean" },
            },
            required: ["fromNumber", "forwardToNumber"],
          },
        },
        groups: { type: "array", items: { type: "string" } },
      },
      required: ["phone_number_id", "forward_sms_enabled"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          phone_number_id: z.string().uuid(),
          forward_sms_enabled: z.boolean(),
          mode: z.enum(["both", "receive"]).optional(),
          recipients: z
            .array(
              z.object({
                number: z.string(),
                name: z.string().optional(),
                group: z.string().optional(),
                messageType: z.enum(["all", "inbound", "outbound", "otp_only"]).optional(),
                enabled: z.boolean().optional(),
              }),
            )
            .optional(),
          forward_to_numbers: z.array(z.string()).optional(),
          sender_rules: z
            .array(
              z.object({
                id: z.string().optional(),
                fromNumber: z.string(),
                forwardToNumber: z.string(),
                label: z.string().optional(),
                enabled: z.boolean().optional(),
              }),
            )
            .optional(),
          groups: z.array(z.string()).optional(),
        })
        .parse(args);

      let targetRecipients: ForwardRecipient[] = [];
      if (Array.isArray(data.recipients)) {
        targetRecipients = data.recipients.map((r) => ({
          number: normalizeE164(r.number),
          name: (r.name || "").trim(),
          group: (r.group || "Personal").trim(),
          messageType: r.messageType ?? "all",
          enabled: r.enabled !== false,
        }));
      } else if (Array.isArray(data.forward_to_numbers)) {
        targetRecipients = data.forward_to_numbers.map((n) => ({
          number: normalizeE164(n),
          name: "",
          group: "Personal",
          messageType: "all",
          enabled: true,
        }));
      } else {
        const { data: existing } = await (supabaseAdmin as any)
          .from("phone_numbers")
          .select("forward_to_number")
          .eq("id", data.phone_number_id)
          .eq("user_id", userId)
          .maybeSingle();
        if (existing?.forward_to_number) {
          targetRecipients = parseForwardRecipients(existing.forward_to_number);
        }
      }

      const seen = new Set<string>();
      const normalizedRecipients: ForwardRecipient[] = [];
      for (const r of targetRecipients) {
        if (!/^\+\d{7,16}$/.test(r.number)) {
          throw new Error(`Invalid E.164 phone number "${r.number}".`);
        }
        if (!seen.has(r.number)) {
          seen.add(r.number);
          normalizedRecipients.push(r);
        }
      }

      const normalizedSenderRules: SenderRule[] = [];
      if (Array.isArray(data.sender_rules)) {
        for (const rule of data.sender_rules) {
          const fromNum = normalizeE164(rule.fromNumber);
          const toNum = normalizeE164(rule.forwardToNumber);
          if (fromNum && toNum) {
            normalizedSenderRules.push({
              id: rule.id || `sr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              fromNumber: fromNum,
              forwardToNumber: toNum,
              label: (rule.label || "").trim(),
              enabled: rule.enabled !== false,
            });
          }
        }
      }

      if (
        data.forward_sms_enabled &&
        normalizedRecipients.length === 0 &&
        normalizedSenderRules.length === 0
      ) {
        throw new Error(
          "At least one forwarding recipient or sender rule is required before enabling auto-forwarding.",
        );
      }

      const mode = data.mode ?? "both";
      const serialized = serializeForwardRecipients(
        normalizedRecipients,
        mode,
        data.groups,
        normalizedSenderRules,
      );

      const { error } = await (supabaseAdmin as any)
        .from("phone_numbers")
        .update({
          forward_to_number: serialized,
          forward_sms_enabled: data.forward_sms_enabled,
          updated_at: new Date().toISOString(),
        })
        .eq("id", data.phone_number_id)
        .eq("user_id", userId);

      if (error) throw new Error(error.message);

      return {
        ok: true,
        forward_sms_enabled: data.forward_sms_enabled,
        config: parseForwardConfig(serialized),
      };
    },
  },
  {
    name: "send_test_forwarding_sms",
    description: "Send a test forwarding SMS to verify forwarding rules on a user-owned phone number.",
    inputSchema: {
      type: "object",
      properties: {
        phone_number_id: { type: "string", description: "UUID of the owned phone_numbers row" },
        target_number: {
          type: "string",
          description: "Optional specific E.164 recipient to test; otherwise tests all enabled recipients",
        },
      },
      required: ["phone_number_id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          phone_number_id: z.string().uuid(),
          target_number: z.string().optional(),
        })
        .parse(args);

      const { data: row, error } = await (supabaseAdmin as any)
        .from("phone_numbers")
        .select("phone_number, forward_to_number")
        .eq("id", data.phone_number_id)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!row) throw new Error("Phone number not found.");

      const targets = data.target_number
        ? [normalizeE164(data.target_number)]
        : getRecipientsForEvent(row.forward_to_number, "inbound", false);

      if (targets.length === 0) {
        throw new Error("No forwarding recipients configured.");
      }

      const results = await Promise.all(
        targets.map(async (target) => {
          const messageId = await sendTelnyxSms(
            row.phone_number,
            target,
            `[Ringringa Test] SMS forwarding from ${row.phone_number} is working.`,
          );
          return { target, messageId };
        }),
      );
      return { ok: true, results };
    },
  },
  {
    name: "list_verified_caller_ids",
    description: "List the user's verified (and pending) outbound caller IDs.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: async (_args, userId) => {
      const { data, error } = await (supabaseAdmin as any)
        .from("verified_caller_ids")
        .select("id, phone_number, status, verified_at, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false });
      if (error) throw new Error(error.message);
      return { caller_ids: data ?? [] };
    },
  },
  {
    name: "initiate_caller_id_verification",
    description: "Start SMS or voice call verification to add a phone number as a verified caller ID.",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "E.164 phone number to verify, e.g. +14155551234" },
        method: { type: "string", enum: ["sms", "call"], description: "Verification method (default: sms)" },
      },
      required: ["phone"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          phone: z.string(),
          method: z.enum(["sms", "call"]).optional(),
        })
        .parse(args);
      const phone = normalizeE164(data.phone);
      if (!/^\+\d{8,15}$/.test(phone)) {
        throw new Error("Enter a valid number in E.164 format, e.g. +14155551234");
      }
      const method = data.method === "call" ? "call" : "sms";

      const res = await fetch(`${TELNYX_BASE}/verified_numbers`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${telnyxKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ phone_number: phone, verification_method: method }),
      });
      const json = (await res.json()) as {
        data?: { id?: string };
        errors?: Array<{ detail?: string; title?: string }>;
      };
      if (!res.ok) {
        throw new Error(
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`,
        );
      }

      await (supabaseAdmin as any).from("verified_caller_ids").upsert(
        {
          user_id: userId,
          phone_number: phone,
          status: "pending",
          telnyx_id: json.data?.id ?? null,
        },
        { onConflict: "user_id,phone_number" },
      );

      return { ok: true, phone, method };
    },
  },
  {
    name: "confirm_caller_id_verification",
    description: "Confirm a pending caller ID verification using the verification code.",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "E.164 phone number" },
        code: { type: "string", description: "Verification code received via SMS or call" },
      },
      required: ["phone", "code"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z.object({ phone: z.string(), code: z.string().min(1) }).parse(args);
      const phone = normalizeE164(data.phone);
      const code = data.code.trim().replace(/\D/g, "");
      if (!code) throw new Error("Verification code is required.");

      const res = await fetch(
        `${TELNYX_BASE}/verified_numbers/${encodeURIComponent(phone)}/actions/verify`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${telnyxKey()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ verification_code: code }),
        },
      );
      const json = (await res.json()) as { errors?: Array<{ detail?: string; title?: string }> };
      if (!res.ok) {
        throw new Error(
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`,
        );
      }

      const { error } = await (supabaseAdmin as any)
        .from("verified_caller_ids")
        .update({ status: "verified", verified_at: new Date().toISOString() })
        .eq("user_id", userId)
        .eq("phone_number", phone);
      if (error) throw new Error(error.message);
      return { ok: true, phone };
    },
  },
  {
    name: "remove_verified_caller_id",
    description: "Remove a verified caller ID from the user's account.",
    inputSchema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "E.164 phone number to remove" },
      },
      required: ["phone"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { phone: rawPhone } = z.object({ phone: z.string() }).parse(args);
      const phone = normalizeE164(rawPhone);
      try {
        await fetch(`${TELNYX_BASE}/verified_numbers/${encodeURIComponent(phone)}`, {
          method: "DELETE",
          headers: { Authorization: `Bearer ${telnyxKey()}` },
        });
      } catch {}

      const { error } = await (supabaseAdmin as any)
        .from("verified_caller_ids")
        .delete()
        .eq("user_id", userId)
        .eq("phone_number", phone);
      if (error) throw new Error(error.message);
      return { ok: true, phone };
    },
  },
  {
    name: "list_messages",
    description:
      "List SMS messages for the user, optionally filtered by peer phone number or direction (inbound/outbound).",
    inputSchema: {
      type: "object",
      properties: {
        peer_number: {
          type: "string",
          description: "Optional E.164 phone number to filter a conversation",
        },
        direction: {
          type: "string",
          enum: ["inbound", "outbound"],
        },
        limit: {
          type: "number",
          description: "Max messages to return (1-200, default 50)",
        },
      },
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          peer_number: z.string().optional(),
          direction: z.enum(["inbound", "outbound"]).optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .parse(args ?? {});

      let query = supabaseAdmin
        .from("messages")
        .select("id, from_number, to_number, body, direction, status, created_at, read_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(data.limit ?? 50);

      if (data.direction) {
        query = query.eq("direction", data.direction);
      }
      if (data.peer_number) {
        const peer = normalizeE164(data.peer_number);
        query = query.or(`from_number.eq.${peer},to_number.eq.${peer}`);
      }

      const { data: rows, error } = await query;
      if (error) throw new Error(error.message);
      return { messages: rows ?? [] };
    },
  },
  {
    name: "send_sms",
    description:
      "Send an SMS from one of the user's owned Ring Ringa phone numbers to a destination phone number.",
    inputSchema: {
      type: "object",
      properties: {
        from: {
          type: "string",
          description: "User-owned sender phone number in E.164 format (from list_phone_numbers)",
        },
        to: {
          type: "string",
          description: "Recipient phone number in E.164 format, e.g. +14155552671",
        },
        body: {
          type: "string",
          description: "SMS message text",
        },
      },
      required: ["from", "to", "body"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          from: z.string().min(4),
          to: z.string().min(4),
          body: z.string().min(1).max(1600),
        })
        .parse(args);

      const from = normalizeE164(data.from);
      const to = normalizeE164(data.to);

      const { data: own, error: ownErr } = await (supabaseAdmin as any)
        .from("phone_numbers")
        .select("id, forward_sms_enabled, forward_to_number")
        .eq("user_id", userId)
        .eq("phone_number", from)
        .maybeSingle();
      if (ownErr) throw new Error(ownErr.message);
      if (!own) throw new Error(`You do not own sender number ${from}.`);

      const telnyxMessageId = await sendTelnyxSms(from, to, data.body);

      const { data: inserted, error: insErr } = await supabaseAdmin
        .from("messages")
        .insert({
          user_id: userId,
          from_number: from,
          to_number: to,
          body: data.body,
          direction: "outbound",
          status: "sent",
          telnyx_message_id: telnyxMessageId,
        })
        .select("id, from_number, to_number, body, status, created_at")
        .single();
      if (insErr) throw new Error(insErr.message);

      if (own.forward_sms_enabled && own.forward_to_number) {
        const config = parseForwardConfig(own.forward_to_number);
        if (config.mode === "both") {
          const targets = getRecipientsForEvent(own.forward_to_number, "outbound", false);
          if (targets.length > 0) {
            const fwdText = `[Sent to ${to}]: ${data.body}`;
            await Promise.allSettled(targets.map((t) => sendTelnyxSms(from, t, fwdText)));
          }
        }
      }

      return { ok: true, message: inserted, telnyx_message_id: telnyxMessageId };
    },
  },
  {
    name: "forward_sms_message",
    description: "Forward an existing SMS message by ID to another phone number.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "UUID of the message to forward" },
        to: { type: "string", description: "Destination E.164 phone number" },
      },
      required: ["message_id", "to"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          message_id: z.string().uuid(),
          to: z.string().min(4),
        })
        .parse(args);

      const { data: msg, error: msgErr } = await supabaseAdmin
        .from("messages")
        .select("id, from_number, to_number, body, direction")
        .eq("id", data.message_id)
        .eq("user_id", userId)
        .maybeSingle();
      if (msgErr) throw new Error(msgErr.message);
      if (!msg) throw new Error("Message not found.");

      const ownedSender = msg.direction === "inbound" ? msg.to_number : msg.from_number;
      const target = normalizeE164(data.to);
      const fwdText = `[Fwd from ${msg.from_number}]: ${msg.body}`;
      const telnyxMessageId = await sendTelnyxSms(ownedSender, target, fwdText);

      return { ok: true, forwarded_to: target, telnyx_message_id: telnyxMessageId };
    },
  },
  {
    name: "delete_message",
    description: "Delete a single SMS message by ID.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "UUID of the message to delete" },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { message_id } = z.object({ message_id: z.string().uuid() }).parse(args);
      const { error } = await supabaseAdmin
        .from("messages")
        .delete()
        .eq("id", message_id)
        .eq("user_id", userId);
      if (error) throw new Error(error.message);
      return { ok: true, message_id };
    },
  },
  {
    name: "delete_conversation",
    description: "Delete all SMS messages with a specific peer phone number.",
    inputSchema: {
      type: "object",
      properties: {
        peer_number: { type: "string", description: "Peer phone number in E.164 format" },
      },
      required: ["peer_number"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { peer_number } = z.object({ peer_number: z.string().min(4) }).parse(args);
      const peer = normalizeE164(peer_number);
      const { error } = await supabaseAdmin
        .from("messages")
        .delete()
        .eq("user_id", userId)
        .or(`from_number.eq.${peer},to_number.eq.${peer}`);
      if (error) throw new Error(error.message);
      return { ok: true, peer_number: peer };
    },
  },
  {
    name: "list_contacts",
    description: "List or search the user's Ring Ringa contacts.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Optional search text matched against name, phone, email, or company",
        },
        limit: { type: "number", description: "Max contacts to return (1-200, default 100)" },
      },
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          query: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional(),
        })
        .parse(args ?? {});

      let q = supabaseAdmin
        .from("contacts")
        .select("id, name, phone, email, company, website, tags, note, created_at, updated_at")
        .eq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(data.limit ?? 100);

      if (data.query && data.query.trim()) {
        const term = data.query.trim().replace(/,/g, " ");
        q = q.or(
          `name.ilike.%${term}%,phone.ilike.%${term}%,email.ilike.%${term}%,company.ilike.%${term}%`,
        );
      }

      const { data: contacts, error } = await q;
      if (error) throw new Error(error.message);
      return { contacts: contacts ?? [] };
    },
  },
  {
    name: "create_contact",
    description: "Create a new contact in Ring Ringa.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        phone: { type: "string" },
        email: { type: "string" },
        company: { type: "string" },
        website: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        note: { type: "string" },
      },
      required: ["name", "phone"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          name: z.string().trim().min(1),
          phone: z.string().trim().min(1),
          email: z.string().trim().optional().nullable(),
          company: z.string().trim().optional().nullable(),
          website: z.string().trim().optional().nullable(),
          tags: z.array(z.string()).optional(),
          note: z.string().optional().nullable(),
        })
        .parse(args);

      const { data: contact, error } = await supabaseAdmin
        .from("contacts")
        .insert({
          user_id: userId,
          name: data.name,
          phone: normalizeE164(data.phone) || data.phone,
          email: data.email ?? null,
          company: data.company ?? null,
          website: data.website ?? null,
          tags: data.tags ?? [],
          note: data.note ?? null,
        })
        .select("*")
        .single();
      if (error) throw new Error(error.message);
      return { contact };
    },
  },
  {
    name: "update_contact",
    description: "Update an existing contact in Ring Ringa by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Contact UUID" },
        name: { type: "string" },
        phone: { type: "string" },
        email: { type: "string" },
        company: { type: "string" },
        website: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        note: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          id: z.string().uuid(),
          name: z.string().trim().min(1).optional(),
          phone: z.string().trim().min(1).optional(),
          email: z.string().trim().optional().nullable(),
          company: z.string().trim().optional().nullable(),
          website: z.string().trim().optional().nullable(),
          tags: z.array(z.string()).optional(),
          note: z.string().optional().nullable(),
        })
        .parse(args);

      const { id, ...rest } = data;
      const patch: {
        updated_at: string;
        name?: string;
        phone?: string;
        email?: string | null;
        company?: string | null;
        website?: string | null;
        tags?: string[];
        note?: string | null;
      } = { updated_at: new Date().toISOString() };
      if (rest.name !== undefined) patch.name = rest.name;
      if (rest.phone !== undefined) patch.phone = normalizeE164(rest.phone) || rest.phone;
      if (rest.email !== undefined) patch.email = rest.email;
      if (rest.company !== undefined) patch.company = rest.company;
      if (rest.website !== undefined) patch.website = rest.website;
      if (rest.tags !== undefined) patch.tags = rest.tags;
      if (rest.note !== undefined) patch.note = rest.note;

      const { data: contact, error } = await supabaseAdmin
        .from("contacts")
        .update(patch)
        .eq("id", id)
        .eq("user_id", userId)
        .select("*")
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!contact) throw new Error("Contact not found.");
      return { contact };
    },
  },
  {
    name: "delete_contact",
    description: "Delete a contact from Ring Ringa by ID.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Contact UUID" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(args);
      const { error } = await supabaseAdmin
        .from("contacts")
        .delete()
        .eq("id", id)
        .eq("user_id", userId);
      if (error) throw new Error(error.message);
      return { ok: true, id };
    },
  },
  {
    name: "list_calls",
    description: "List the user's call history (status, duration, cost, numbers, timestamps).",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max calls to return (1-100, default 30)" },
      },
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { limit } = z
        .object({ limit: z.number().int().min(1).max(100).optional() })
        .parse(args ?? {});
      const { data, error } = await supabaseAdmin
        .from("calls")
        .select(
          "id, from_number, to_number, country_code, status, duration_seconds, rate_per_minute, cost, created_at",
        )
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(limit ?? 30);
      if (error) throw new Error(error.message);
      return { calls: data ?? [] };
    },
  },
  {
    name: "get_call_details",
    description: "Get full details for a call by ID, including transcript and recording URL if available.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Call UUID" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { id } = z.object({ id: z.string().uuid() }).parse(args);
      const { data, error } = await supabaseAdmin
        .from("calls")
        .select("*")
        .eq("id", id)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) throw new Error("Call not found.");
      return { call: data };
    },
  },
  {
    name: "make_call",
    description:
      "Place an outbound phone call via Ring Ringa (Telnyx Call Control). Can speak an automated TTS message when answered, bridge/transfer to another phone number, or stay open for speak_on_call / hangup_call.",
    inputSchema: {
      type: "object",
      properties: {
        to: {
          type: "string",
          description: "Destination phone number in E.164 format, e.g. +14155552671",
        },
        from: {
          type: "string",
          description:
            "Optional caller ID in E.164 format (owned Ring Ringa number or verified caller ID). Defaults to your primary number or public caller ID.",
        },
        message: {
          type: "string",
          description:
            "Optional text-to-speech message to speak automatically as soon as the recipient answers.",
        },
        voice: {
          type: "string",
          enum: ["female", "male"],
          description: "TTS voice for the automated message (default: female)",
        },
        bridge_to: {
          type: "string",
          description:
            "Optional E.164 phone number to bridge/transfer the call to once answered (after speaking message, if provided).",
        },
        hangup_after_speak: {
          type: "boolean",
          description:
            "If true and message is set (without bridge_to), automatically hang up after speaking the message (default: false).",
        },
      },
      required: ["to"],
      additionalProperties: false,
    },
    execute: async (args, userId, ctx) => {
      const data = z
        .object({
          to: z.string().min(4),
          from: z.string().optional(),
          message: z.string().max(2000).optional(),
          voice: z.enum(["female", "male"]).optional(),
          bridge_to: z.string().optional(),
          hangup_after_speak: z.boolean().optional(),
        })
        .parse(args);

      const connectionId =
        process.env.TELNYX_CALL_CONTROL_APP_ID ?? process.env.TELNYX_CONNECTION_ID;
      if (!connectionId) {
        throw new Error(
          "Outbound AI calling is not configured (missing TELNYX_CONNECTION_ID / TELNYX_CALL_CONTROL_APP_ID).",
        );
      }

      const { data: profile, error: profErr } = await supabaseAdmin
        .from("profiles")
        .select("credit_balance")
        .eq("id", userId)
        .maybeSingle();
      if (profErr) throw new Error(profErr.message);
      if (!profile || Number(profile.credit_balance) <= 0) {
        throw new Error("Insufficient credits. Please top up your Ring Ringa balance to make calls.");
      }

      const to = normalizeE164(data.to);
      if (!/^\+\d{7,16}$/.test(to)) {
        throw new Error(`Invalid destination phone number "${data.to}". Use E.164 format.`);
      }

      let fromNumber = data.from ? normalizeE164(data.from) : null;
      if (fromNumber) {
        const [{ data: owned }, { data: verified }] = await Promise.all([
          supabaseAdmin
            .from("phone_numbers")
            .select("phone_number")
            .eq("user_id", userId)
            .eq("phone_number", fromNumber)
            .neq("status", "pending_payment")
            .maybeSingle(),
          (supabaseAdmin as any)
            .from("verified_caller_ids")
            .select("phone_number")
            .eq("user_id", userId)
            .eq("phone_number", fromNumber)
            .eq("status", "verified")
            .maybeSingle(),
        ]);
        if (!owned && !verified) {
          throw new Error(`You do not own or have verified caller ID ${fromNumber}.`);
        }
      } else {
        const { data: firstOwned } = await supabaseAdmin
          .from("phone_numbers")
          .select("phone_number")
          .eq("user_id", userId)
          .neq("status", "pending_payment")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        fromNumber =
          firstOwned?.phone_number ??
          process.env.TELNYX_PUBLIC_CALLER_ID ??
          process.env.TELNYX_DEFAULT_CALLER_ID ??
          process.env.PUBLIC_CALLER_ID ??
          null;
      }

      if (!fromNumber) {
        throw new Error("No caller ID or owned phone number available to place the call.");
      }

      const rateInfo = getRateForNumber(to);
      const { data: callRow, error: insErr } = await supabaseAdmin
        .from("calls")
        .insert({
          user_id: userId,
          to_number: to,
          from_number: fromNumber,
          country_code: rateInfo.country,
          rate_per_minute: rateInfo.rate,
          status: "initiated",
        })
        .select("id")
        .single();
      if (insErr) throw new Error(insErr.message);

      const bridgeTo = data.bridge_to ? normalizeE164(data.bridge_to) : undefined;
      const clientState = btoa(
        JSON.stringify({
          callId: callRow.id,
          userId,
          message: data.message,
          bridgeTo,
          voice: data.voice ?? "female",
          hangupAfterSpeak: data.hangup_after_speak ?? false,
        }),
      );

      const telnyxBody: Record<string, unknown> = {
        connection_id: connectionId,
        to,
        from: fromNumber,
        client_state: clientState,
      };
      if (ctx.origin) {
        telnyxBody.webhook_url = `${ctx.origin}/api/public/telnyx-call-webhook`;
      }

      const res = await fetch(`${TELNYX_BASE}/calls`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${telnyxKey()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(telnyxBody),
      });

      const json = (await res.json()) as {
        data?: { call_control_id?: string; call_leg_id?: string; is_alive?: boolean };
        errors?: Array<{ detail?: string; title?: string }>;
      };

      if (!res.ok) {
        const detail =
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`;
        await supabaseAdmin
          .from("calls")
          .update({ status: "failed", updated_at: new Date().toISOString() })
          .eq("id", callRow.id);
        throw new Error(detail);
      }

      const callControlId = json.data?.call_control_id ?? null;
      if (callControlId) {
        await supabaseAdmin
          .from("calls")
          .update({
            telnyx_call_control_id: callControlId,
            updated_at: new Date().toISOString(),
          })
          .eq("id", callRow.id);
      }

      return {
        ok: true,
        call_id: callRow.id,
        telnyx_call_control_id: callControlId,
        from: fromNumber,
        to,
        rate_per_minute: rateInfo.rate,
        status: "initiated",
      };
    },
  },
  {
    name: "speak_on_call",
    description: "Speak a text-to-speech message on an active Ring Ringa call.",
    inputSchema: {
      type: "object",
      properties: {
        call_id: { type: "string", description: "Call UUID (from make_call or list_calls)" },
        message: { type: "string", description: "Text to speak on the call" },
        voice: { type: "string", enum: ["female", "male"] },
      },
      required: ["call_id", "message"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const data = z
        .object({
          call_id: z.string().uuid(),
          message: z.string().min(1).max(2000),
          voice: z.enum(["female", "male"]).optional(),
        })
        .parse(args);

      const { data: callRow, error } = await supabaseAdmin
        .from("calls")
        .select("id, telnyx_call_control_id, status")
        .eq("id", data.call_id)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!callRow) throw new Error("Call not found.");
      if (!callRow.telnyx_call_control_id) {
        throw new Error("This call does not have an active Telnyx Call Control ID.");
      }

      const res = await fetch(
        `${TELNYX_BASE}/calls/${encodeURIComponent(callRow.telnyx_call_control_id)}/actions/speak`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${telnyxKey()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            payload: data.message,
            voice: data.voice ?? "female",
            language: "en-US",
          }),
        },
      );
      const json = (await res.json()) as { errors?: Array<{ detail?: string; title?: string }> };
      if (!res.ok) {
        throw new Error(
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`,
        );
      }
      return { ok: true, call_id: data.call_id };
    },
  },
  {
    name: "hangup_call",
    description: "Hang up an active Ring Ringa call.",
    inputSchema: {
      type: "object",
      properties: {
        call_id: { type: "string", description: "Call UUID (from make_call or list_calls)" },
      },
      required: ["call_id"],
      additionalProperties: false,
    },
    execute: async (args, userId) => {
      const { call_id } = z.object({ call_id: z.string().uuid() }).parse(args);
      const { data: callRow, error } = await supabaseAdmin
        .from("calls")
        .select("id, telnyx_call_control_id")
        .eq("id", call_id)
        .eq("user_id", userId)
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!callRow) throw new Error("Call not found.");
      if (!callRow.telnyx_call_control_id) {
        throw new Error("This call does not have an active Telnyx Call Control ID.");
      }

      const res = await fetch(
        `${TELNYX_BASE}/calls/${encodeURIComponent(callRow.telnyx_call_control_id)}/actions/hangup`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${telnyxKey()}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        },
      );
      const json = (await res.json()) as { errors?: Array<{ detail?: string; title?: string }> };
      if (!res.ok) {
        throw new Error(
          json.errors?.[0]?.detail ?? json.errors?.[0]?.title ?? `Telnyx returned ${res.status}`,
        );
      }
      return { ok: true, call_id };
    },
  },
];

const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

export async function handleMcpJsonRpc(
  payload: JsonRpcRequest,
  userId: string,
  origin?: string,
): Promise<Record<string, unknown> | null> {
  const id = payload.id ?? null;
  const method = payload.method;

  if (!method || payload.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 Request" },
    };
  }

  // Notifications have no id (or are notification methods) and expect no response body.
  if (method.startsWith("notifications/") || payload.id === undefined) {
    return null;
  }

  try {
    switch (method) {
      case "initialize": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: "ring-ringa",
              version: "1.0.0",
            },
            instructions:
              "Ring Ringa MCP server for managing SMS messages, contacts, SMS forwarding, verified caller IDs, call history, rates, and account balance. Purchasing phone numbers is disabled.",
          },
        };
      }

      case "ping": {
        return { jsonrpc: "2.0", id, result: {} };
      }

      case "tools/list": {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            tools: TOOLS.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          },
        };
      }

      case "tools/call": {
        const params = payload.params ?? {};
        const name = typeof params.name === "string" ? params.name : "";
        const tool = TOOL_MAP.get(name);
        if (!tool) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          };
        }

        try {
          const result = await tool.execute(params.arguments ?? {}, userId, { userId, origin });
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify(result, null, 2),
                },
              ],
            },
          };
        } catch (toolErr) {
          const message =
            toolErr instanceof Error ? toolErr.message : "Tool execution failed";
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: message }],
              isError: true,
            },
          };
        }
      }

      default: {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        };
      }
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : "Internal server error",
      },
    };
  }
}

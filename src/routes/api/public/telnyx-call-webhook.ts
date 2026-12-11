import { createFileRoute } from "@tanstack/react-router";
import { supabaseAdmin } from "@/integrations/supabase/client.server";

const TELNYX_BASE = "https://api.telnyx.com/v2";

type CallClientState = {
  callId?: string;
  userId?: string;
  message?: string;
  bridgeTo?: string;
  voice?: string;
  hangupAfterSpeak?: boolean;
};

function decodeClientState(raw: unknown): CallClientState {
  if (typeof raw !== "string" || !raw) return {};
  try {
    const json = atob(raw);
    return JSON.parse(json) as CallClientState;
  } catch {
    return {};
  }
}

async function telnyxCallAction(
  callControlId: string,
  action: string,
  body: Record<string, unknown>,
) {
  const key = process.env.TELNYX_API_KEY;
  if (!key) return;
  const res = await fetch(
    `${TELNYX_BASE}/calls/${encodeURIComponent(callControlId)}/actions/${action}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    console.warn(`[telnyx-call-webhook] action ${action} failed (${res.status}): ${text}`);
  }
}

export const Route = createFileRoute("/api/public/telnyx-call-webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let payload: any;
        try {
          payload = await request.json();
        } catch {
          return new Response("Bad JSON", { status: 400 });
        }

        const ev = payload?.data;
        const eventType: string | undefined = ev?.event_type;
        const p = ev?.payload ?? {};
        const callControlId: string | undefined = p?.call_control_id;
        const state = decodeClientState(p?.client_state);

        if (!eventType || !callControlId) {
          return new Response("ok");
        }

        if (eventType === "call.initiated") {
          if (state.callId) {
            await supabaseAdmin
              .from("calls")
              .update({
                telnyx_call_control_id: callControlId,
                status: "ringing",
                updated_at: new Date().toISOString(),
              })
              .eq("id", state.callId);
          }
          return new Response("ok");
        }

        if (eventType === "call.answered") {
          if (state.callId) {
            await supabaseAdmin
              .from("calls")
              .update({
                telnyx_call_control_id: callControlId,
                status: "answered",
                updated_at: new Date().toISOString(),
              })
              .eq("id", state.callId);
          }

          if (state.message) {
            await telnyxCallAction(callControlId, "speak", {
              payload: state.message,
              voice: state.voice || "female",
              language: "en-US",
              client_state: p?.client_state,
            });
          } else if (state.bridgeTo) {
            await telnyxCallAction(callControlId, "transfer", {
              to: state.bridgeTo,
              from: p?.from,
            });
          }
          return new Response("ok");
        }

        if (eventType === "call.speak.ended") {
          if (state.bridgeTo) {
            await telnyxCallAction(callControlId, "transfer", {
              to: state.bridgeTo,
              from: p?.from,
            });
          } else if (state.hangupAfterSpeak) {
            await telnyxCallAction(callControlId, "hangup", {});
          }
          return new Response("ok");
        }

        if (eventType === "call.recording.saved") {
          const recordingUrl: string | undefined =
            p?.recording_urls?.mp3 ?? p?.recording_urls?.wav ?? p?.public_recording_urls?.mp3;
          if (recordingUrl && state.callId) {
            await supabaseAdmin
              .from("calls")
              .update({
                recording_url: recordingUrl,
                updated_at: new Date().toISOString(),
              })
              .eq("id", state.callId);
          }
          return new Response("ok");
        }

        if (eventType === "call.hangup") {
          const startIso: string | undefined = p?.start_time;
          const endIso: string | undefined = p?.end_time;
          let durationSeconds = 0;
          if (startIso && endIso) {
            const ms = Date.parse(endIso) - Date.parse(startIso);
            if (Number.isFinite(ms) && ms > 0) {
              durationSeconds = Math.max(1, Math.round(ms / 1000));
            }
          }

          const hangupCause: string = p?.hangup_cause ?? "normal_clearing";
          const finalStatus =
            durationSeconds > 0
              ? "completed"
              : hangupCause === "no_answer" || hangupCause === "timeout"
                ? "no_answer"
                : "failed";

          const matchCol = state.callId ? "id" : "telnyx_call_control_id";
          const matchVal = state.callId ?? callControlId;

          const { data: callRow } = await supabaseAdmin
            .from("calls")
            .select("id, user_id, rate_per_minute, status")
            .eq(matchCol, matchVal)
            .maybeSingle();

          if (callRow) {
            const rate = Number(callRow.rate_per_minute ?? 0);
            const cost = Math.round((durationSeconds / 60) * rate * 10000) / 10000;

            await supabaseAdmin
              .from("calls")
              .update({
                duration_seconds: durationSeconds,
                cost,
                status: finalStatus,
                updated_at: new Date().toISOString(),
              })
              .eq("id", callRow.id);

            if (cost > 0 && callRow.status !== "completed") {
              await supabaseAdmin.rpc("deduct_credits", {
                _user_id: callRow.user_id,
                _amount: cost,
              });
            }
          }
          return new Response("ok");
        }

        return new Response("ok");
      },
    },
  },
});

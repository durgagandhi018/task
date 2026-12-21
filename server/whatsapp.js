import QRCode from 'qrcode';

export const REQUIRED_WHATSAPP_ENV = ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'];

export function getWhatsAppConfig() {
  const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const templateName = String(process.env.WHATSAPP_TEMPLATE_NAME || '').trim();
  return {
    provider: 'whatsapp_cloud',
    configured: Boolean(token && phoneNumberId),
    requiredEnv: REQUIRED_WHATSAPP_ENV,
    templateConfigured: Boolean(templateName),
  };
}

// Accepts Indian 10-digit numbers, +91 numbers, or international E.164-style numbers.
// Returns digits with country code (no +) or null when invalid.
export function normalizePhone(raw) {
  let digits = String(raw || '').replace(/[^\d]/g, '');
  if (!digits) return null;
  if (digits.length === 10 && /^[6-9]/.test(digits)) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
    return /^[6-9]\d{9}$/.test(digits) ? `91${digits}` : null;
  }
  if (digits.length === 12 && digits.startsWith('91')) return digits;
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith('0')) return digits;
  return null;
}

function formatCaption({ event, tier, ticket, booking, seatLabel }) {
  const seatPart = seatLabel ? ` · Seat ${seatLabel}` : '';
  const date = event?.date ? new Date(event.date).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '';
  return (
    `🎟️ GatePass QR pass\n` +
    `${event?.title || 'Event'}${date ? ` — ${date}` : ''}\n` +
    `${event?.venue || ''}\n` +
    `Tier: ${tier?.name || 'Ticket'}${seatPart}\n` +
    `Pass code: ${ticket.token}\n` +
    `Booking: ${booking.ref} · ${booking.name}\n` +
    `Show this QR at the gate. Each pass scans once.`
  );
}

function apiBase(version, phoneNumberId) {
  return `https://graph.facebook.com/${version}/${phoneNumberId}`;
}

async function parseJson(res) {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

async function uploadMedia({ token, version, phoneNumberId, buffer, filename }) {
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', 'image/png');
  form.append('file', new Blob([buffer], { type: 'image/png' }), filename);
  const res = await fetch(`${apiBase(version, phoneNumberId)}/media`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
    signal: AbortSignal.timeout(15000),
  });
  const data = await parseJson(res);
  if (!res.ok || !data?.id) {
    throw new Error(data?.error?.message || `WhatsApp media upload failed (${res.status})`);
  }
  return data.id;
}

async function postMessage({ token, version, phoneNumberId, payload }) {
  const res = await fetch(`${apiBase(version, phoneNumberId)}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const data = await parseJson(res);
  if (!res.ok) {
    throw new Error(data?.error?.message || `WhatsApp message send failed (${res.status})`);
  }
  return data?.messages?.[0]?.id || null;
}

export async function sendBookingPassesOnWhatsApp({ booking, event, tier, tickets }) {
  const config = getWhatsAppConfig();
  const attemptedAt = new Date().toISOString();
  if (!config.configured) {
    return {
      status: 'not_configured',
      to: booking.phone || null,
      attemptedAt,
      requiredEnv: REQUIRED_WHATSAPP_ENV,
      note: 'WhatsApp delivery is not enabled yet. Passes remain available on the booking page.',
    };
  }
  if (!booking.phone || !tickets?.length) {
    return { status: 'failed', to: booking.phone || null, attemptedAt, error: 'Missing WhatsApp number or passes.' };
  }

  const token = String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const phoneNumberId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const version = String(process.env.WHATSAPP_API_VERSION || 'v21.0').trim() || 'v21.0';
  const templateName = String(process.env.WHATSAPP_TEMPLATE_NAME || '').trim();
  const templateLanguage = String(process.env.WHATSAPP_TEMPLATE_LANGUAGE || 'en').trim() || 'en';

  const messageIds = [];
  const errors = [];
  for (const ticket of tickets) {
    try {
      const buffer = await QRCode.toBuffer(ticket.token, {
        width: 640,
        margin: 2,
        errorCorrectionLevel: 'M',
      });
      const mediaId = await uploadMedia({
        token,
        version,
        phoneNumberId,
        buffer,
        filename: `pass-${ticket.token}.png`,
      });
      const caption = formatCaption({
        event,
        tier,
        ticket,
        booking,
        seatLabel: ticket.seatLabel || null,
      });
      let messageId;
      if (templateName) {
        // Approved template: image header + body variables (attendee name, event title, booking ref).
        messageId = await postMessage({
          token,
          version,
          phoneNumberId,
          payload: {
            messaging_product: 'whatsapp',
            to: booking.phone,
            type: 'template',
            template: {
              name: templateName,
              language: { code: templateLanguage },
              components: [
                { type: 'header', parameters: [{ type: 'image', image: { id: mediaId } }] },
                {
                  type: 'body',
                  parameters: [
                    { type: 'text', text: booking.name },
                    { type: 'text', text: event?.title || 'your event' },
                    { type: 'text', text: booking.ref },
                  ],
                },
              ],
            },
          },
        });
      } else {
        messageId = await postMessage({
          token,
          version,
          phoneNumberId,
          payload: {
            messaging_product: 'whatsapp',
            to: booking.phone,
            type: 'image',
            image: { id: mediaId, caption },
          },
        });
      }
      if (messageId) messageIds.push(messageId);
    } catch (err) {
      errors.push(err.message);
    }
  }

  const sentAt = new Date().toISOString();
  if (messageIds.length === tickets.length) {
    return { status: 'sent', to: booking.phone, attemptedAt, sentAt, messageIds };
  }
  if (messageIds.length > 0) {
    return {
      status: 'partial',
      to: booking.phone,
      attemptedAt,
      sentAt,
      messageIds,
      error: errors.join('; ').slice(0, 400),
    };
  }
  return {
    status: 'failed',
    to: booking.phone,
    attemptedAt,
    sentAt,
    error: errors.join('; ').slice(0, 400) || 'WhatsApp delivery failed.',
    requiredEnv: REQUIRED_WHATSAPP_ENV,
  };
}

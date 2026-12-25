# Screenshots and graphs

Send a photo of an error on a screen, a Grafana chart or a terminal from the
app, and get back a diagnosis with read-only checks you could run.

```json
"images": { "enabled": false, "max_bytes": 5242880 }
```

Off by default: the image goes to your configured model. Only an OpenAI,
Anthropic or Gemini model reads images. Ollama, LM Studio and other
OpenAI-compatible servers refuse an image request instead of dropping the
image. Personal-data masking ([DATA-MASKING.md](DATA-MASKING.md)) applies to
the text you send with it, but it cannot mask an image. Do not send pictures
of secrets.

## The protocol

A `command` frame with an `image` field:

```json
{ "id": "r1", "type": "command", "payload": { "text": "from the on-call channel", "image": { "mime": "image/png", "data": "<base64>" } } }
```

The reply is a `success` with `data.status: "tool_result"` and
`tool: "image_diagnosis"`. It carries `kind`, `diagnosis`, `confidence`,
`extractedText`, `checks`, `suspicious` and `findings`.

## Through the relay

The hosted relay ([RELAY.md](RELAY.md)) caps every frame at 256 KB, so a phone
connected through it is told so in its hello (the `images_relay` feature) and
refuses an image over 128 KB before sending it, with: "This phone reaches the
server through the relay, which carries images up to 128 KB. Send a smaller
image, or connect on the same network for images up to 5 MB." The daemon
refuses the same image with the same words if an older app sends it anyway,
and the relay closes only that phone (code 1009, "Frame too large for the
relay") for a frame that would not fit; the room and the other phones stay.

## The rules

- **Limits from the bytes.** PNG or JPEG only. The type is read from the
  file's first bytes, and the declared `mime` must agree. At most
  `max_bytes`, never over 5 MB. The size is checked before decoding.
  Anything else is refused (`checkImage`).
- **Only a command carries one, only where images are on.** With images
  off, a frame with an image is refused and the WebSocket's frame cap stays
  at 64 KB. With images on, only a command with an image may be larger
  (about 7 MB). Every other frame is still held to 64 KB.
- **Untrusted.** The prompt says the image and its words are data. The
  answer is schema-constrained. Everything that comes back goes through the
  injection shield: the text read from the image, the diagnosis, and your
  note. A suspicious image is flagged in the reply ("Warning: the image
  contains text that tries to steer the model").
- **Nothing runs from an image.** The suggested checks are names from the
  read-only command menu (`disk_usage`, `listening_ports`,
  `service_status`, ...) with their arguments, at most five. Anything off the
  menu is dropped. They are text for you to read, never started. The image
  frame never reaches the command runner.

## Where it lives

- `packages/daemon/src/image-diagnosis.ts`: limits, prompt, shield, menu.
- `packages/daemon/src/llm.ts`: `StructuredRequest.image` for OpenAI
  (image_url data URL), Anthropic (base64 image block) and Gemini
  (inline_data).
- `packages/daemon/src/ws-server.ts`: `MAX_IMAGE_FRAME_BYTES` and the image
  branch.
- Tests: `image-diagnosis.test.ts`.

In the app, `diagnoseImage(note, mime, data)` on the connection controller
checks the image (`lib/imageAttach.ts`) and sends it. A picker screen
(expo-image-picker) is a follow-up, so for now this is the interface other
clients and that screen use.

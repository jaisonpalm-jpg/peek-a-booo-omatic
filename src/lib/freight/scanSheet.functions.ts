import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

// Input: one or more data URLs (image/jpeg or image/png) of build sheet pages.
const ImageDataUrl = z
  .string()
  .min(32)
  .max(15_000_000)
  .refine((s) => s.startsWith("data:image/"), "Must be an image data URL");

const InputSchema = z
  .object({
    // Backwards-compatible: accept either a single imageDataUrl or an array of images.
    imageDataUrl: ImageDataUrl.optional(),
    images: z.array(ImageDataUrl).min(1).max(30).optional(),
  })
  .refine((v) => v.imageDataUrl || (v.images && v.images.length > 0), {
    message: "Provide at least one image",
  });

const PieceSchema = z.object({
  description: z.string().min(1).max(200),
  length: z.number().nonnegative().max(1200),
  width: z.number().nonnegative().max(1200),
  height: z.number().nonnegative().max(1200),
  qty: z.number().int().positive().max(9999),
});

const ResultSchema = z.object({
  pieces: z.array(PieceSchema).max(5000),
  notes: z.string().max(500).optional().default(""),
});

const SYSTEM_PROMPT = `You are a freight build-sheet parser. The user uploads a photo of a handwritten or printed build sheet listing freight pieces (ductwork, pipe, fittings, equipment, etc.).

Extract every line item as a piece with:
- description: short human label (include size/diameter if shown, e.g. '24" Spiral Pipe')
- length, width, height: all in INCHES (convert feet→inches: 1 ft = 12 in; if a piece is round, set width = height = diameter; if a dimension is missing, infer from context — for round pipe of diameter D and length L, use length=L, width=D, height=D)
- qty: integer count

Return ONLY via the extract_pieces tool. Do not fabricate pieces. Skip header rows, totals, and notes.`;

const GEMINI_MODEL = "gemini-2.5-flash";

function dataUrlToInlineData(dataUrl: string): { mimeType: string; data: string } {
  const match = /^data:(image\/[a-zA-Z+.-]+);base64,(.+)$/.exec(dataUrl);
  if (!match) {
    throw new Error("Image data URL must be base64-encoded (data:image/...;base64,...).");
  }
  return { mimeType: match[1], data: match[2] };
}

export const scanBuildSheet = createServerFn({ method: "POST" })
  .inputValidator((data: unknown) => InputSchema.parse(data))
  .handler(async ({ data }) => {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY is not configured on the server.");
    }

    const tool = {
      functionDeclarations: [
        {
          name: "extract_pieces",
          description: "Return the freight pieces extracted from the build sheet image.",
          parameters: {
            type: "object",
            properties: {
              pieces: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    description: { type: "string" },
                    length: { type: "number", description: "Length in inches" },
                    width: { type: "number", description: "Width in inches" },
                    height: { type: "number", description: "Height in inches" },
                    qty: { type: "integer", minimum: 1 },
                  },
                  required: ["description", "length", "width", "height", "qty"],
                },
              },
              notes: { type: "string" },
            },
            required: ["pieces"],
          },
        },
      ],
    };

    const images = data.images ?? (data.imageDataUrl ? [data.imageDataUrl] : []);

    const promptText =
      images.length > 1
        ? `Extract every freight piece from these ${images.length} build sheet pages. Treat them as one combined sheet. Return all dimensions in inches.`
        : "Extract every freight piece from this build sheet. Return all dimensions in inches.";

    const parts: Array<{ text: string } | { inline_data: { mime_type: string; data: string } }> = [
      { text: promptText },
      ...images.map((url) => {
        const { mimeType, data: base64 } = dataUrlToInlineData(url);
        return { inline_data: { mime_type: mimeType, data: base64 } };
      }),
    ];

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts }],
          tools: [tool],
          tool_config: {
            function_calling_config: { mode: "ANY", allowed_function_names: ["extract_pieces"] },
          },
        }),
      },
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      if (res.status === 429) {
        throw new Error("Rate limit reached on the scanner. Please wait a moment and try again.");
      }
      throw new Error(`Scanner failed (${res.status}): ${body.slice(0, 200)}`);
    }

    const json = (await res.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{ functionCall?: { name?: string; args?: unknown } }>;
        };
      }>;
    };

    const args = json.candidates?.[0]?.content?.parts?.find(
      (part) => part.functionCall?.name === "extract_pieces",
    )?.functionCall?.args;

    if (!args) {
      throw new Error("The scanner returned no structured result. Try a clearer photo.");
    }

    const result = ResultSchema.parse(args);
    return result;
  });

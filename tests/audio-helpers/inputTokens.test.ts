// Maintained by hand and listed in .fernignore, so SDK regeneration leaves it in place.

import { DecisionsClient } from "../../src/Client";

describe("inputTokens", () => {
    it("sends the duration of each named file and no top-level duration", async () => {
        const sent: unknown[] = [];
        const client = new DecisionsClient({
            apiKey: "test",
            fetch: async (_url, init) => {
                sent.push(JSON.parse(init?.body as string));
                return new Response(JSON.stringify({ estimated_input_tokens: 100 }), {
                    headers: { "content-type": "application/json" },
                });
            },
        });
        const questions = { natural: { type: "noul" as const, instructions: "Is {{take_a}} natural?" } };

        const response = await client.decisions.inputTokens({
            files: { take_a: { audioDurationMs: 2000 }, take_b: { audioDurationMs: 3000 } },
            questions,
        });

        expect(sent).toEqual([
            { files: { take_a: { audio_duration_ms: 2000 }, take_b: { audio_duration_ms: 3000 } }, questions },
        ]);
        expect(response).toEqual({ estimatedInputTokens: 100 });
    });
});

# Reference
## decisions
<details><summary><code>client.decisions.<a href="/src/api/resources/decisions/client/Client.ts">create</a>({ ...params }) -> Decisions.DecisionsResponse</code></summary>
<dl>
<dd>

#### 📝 Description

<dl>
<dd>

<dl>
<dd>

Asks questions about one or more audio files and returns an answer to each, with the `run_id` of the model run that produced them. Each answer estimates how human raters would respond, so you choose the thresholds for acting on it.

All the questions in a request are answered together, so an answer can change when other questions are added, removed or reordered. To compare answers across recordings, send the same questions in the same order. To ask the same questions about many files, send one request per file.

## Audio

Send MP3, WAV, or raw mono PCM in the `file` part. For raw PCM, set the `file` part's `Content-Type` to `audio/pcm` with both `rate` (16000, 44100, or 48000 Hz) and `channels=1`. Send headerless signed 16-bit little-endian mono samples. Capture microphone audio in mono. The model uses one channel, and mono PCM uses half the bandwidth of stereo at the same sample rate. For stereo recordings, downmix to mono before sending raw PCM or upload a WAV or MP3 file. Setting `channels=1` alone does not convert stereo samples to mono.

This example sends `clip.pcm`, a mono recording at 16 kHz.

```bash
curl https://api.cloud.hume.ai/v0/decisions/file \
  -H "X-Hume-Api-Key: $HUME_API_KEY" \
  -F 'request={"questions":{"q":{"type":"noul","instructions":"Is the speaker laughing?"}}};type=application/json' \
  -F 'file=@clip.pcm;type=audio/pcm;rate=16000;channels=1'
```

## Several files

To compare files, upload each MP3 or WAV file in a part you name, in place of the `file` part, and mark where each one plays by writing its part name in double braces, such as `{{take_a}}`. A marker can go in a question's `instructions`, in a `noul` question's `true` or `false`, or be the whole `description` of a `choice` option, which makes the file that option.

```bash
curl https://api.cloud.hume.ai/v0/decisions/file \
  -H "X-Hume-Api-Key: $HUME_API_KEY" \
  -F 'request={"questions":{"natural":{"type":"choice","instructions":"Which take sounds more natural?","criteria":[{"name":"take_a","description":"{{take_a}}"},{"name":"take_b","description":"{{take_b}}"}]}}};type=application/json' \
  -F take_a=@take_a.wav \
  -F take_b=@take_b.wav
```
</dd>
</dl>
</dd>
</dl>

#### 🔌 Usage

<dl>
<dd>

<dl>
<dd>

```typescript
await client.decisions.create({
    request: {
        context: "A simulated test call in which a voice AI agent helps a caller reschedule an appointment. Both voices are synthetic, and the agent speaks first.",
        questions: {
            "talks_over_caller": {
                type: "noul",
                instructions: "Does the agent talk over the caller?"
            },
            "agent_tone": {
                type: "choice",
                instructions: "Which best describes the tone of the agent?",
                criteria: [{
                        name: "warm",
                        description: "Warm and friendly toward the caller"
                    }, {
                        name: "neutral",
                        description: "Polite but impersonal"
                    }, {
                        name: "curt",
                        description: "Short or dismissive with the caller"
                    }]
            },
            "agent_naturalness": {
                type: "score",
                instructions: "How natural does the agent sound?",
                criteria: ["Not at all", "2", "3", "4", "Extremely"]
            },
            "agent_glitches": {
                type: "span",
                instructions: "Where does the agent glitch, slur or sound robotic?"
            }
        }
    }
});

```
</dd>
</dl>
</dd>
</dl>

#### ⚙️ Parameters

<dl>
<dd>

<dl>
<dd>

**request:** `Decisions.DecisionsUpload` 
    
</dd>
</dl>

<dl>
<dd>

**requestOptions:** `DecisionsClient.RequestOptions` 
    
</dd>
</dl>
</dd>
</dl>


</dd>
</dl>
</details>

<details><summary><code>client.decisions.<a href="/src/api/resources/decisions/client/Client.ts">inputTokens</a>({ ...params }) -> Decisions.InputTokensResponse</code></summary>
<dl>
<dd>

#### 📝 Description

<dl>
<dd>

<dl>
<dd>

Estimates the input tokens of a decisions request from its questions and the duration of its audio. The body takes the same `context` and `questions` as the `request` part of a `POST /v0/decisions/file` request, plus the duration of the audio in milliseconds: `audio_duration_ms` for a request with one file, or `files` for a request with several.
</dd>
</dl>
</dd>
</dl>

#### 🔌 Usage

<dl>
<dd>

<dl>
<dd>

```typescript
await client.decisions.inputTokens({
    audioDurationMs: 135000,
    context: "A simulated test call in which a voice AI agent helps a caller reschedule an appointment. Both voices are synthetic, and the agent speaks first.",
    questions: {
        "talks_over_caller": {
            type: "noul",
            instructions: "Does the agent talk over the caller?"
        },
        "agent_tone": {
            type: "choice",
            instructions: "Which best describes the tone of the agent?",
            criteria: [{
                    name: "warm",
                    description: "Warm and friendly toward the caller"
                }, {
                    name: "neutral",
                    description: "Polite but impersonal"
                }, {
                    name: "curt",
                    description: "Short or dismissive with the caller"
                }]
        },
        "agent_naturalness": {
            type: "score",
            instructions: "How natural does the agent sound?",
            criteria: ["Not at all", "2", "3", "4", "Extremely"]
        },
        "agent_glitches": {
            type: "span",
            instructions: "Where does the agent glitch, slur or sound robotic?"
        }
    }
});

```
</dd>
</dl>
</dd>
</dl>

#### ⚙️ Parameters

<dl>
<dd>

<dl>
<dd>

**request:** `Decisions.InputTokensRequest` 
    
</dd>
</dl>

<dl>
<dd>

**requestOptions:** `DecisionsClient.RequestOptions` 
    
</dd>
</dl>
</dd>
</dl>


</dd>
</dl>
</details>

## runs
<details><summary><code>client.runs.<a href="/src/api/resources/runs/client/Client.ts">list</a>({ ...params }) -> Decisions.RunsPage</code></summary>
<dl>
<dd>

#### 📝 Description

<dl>
<dd>

<dl>
<dd>

Your organization's runs, newest first, one page at a time. The filters combine.

A run is one decisions request that reached the model. A successful decisions request is recorded as a run, which can take a moment to appear in this list, and under heavy load may not be recorded. A decisions request that fails before its input reaches the model, including every request rejected with a `4xx` status, has none.
</dd>
</dl>
</dd>
</dl>

#### 🔌 Usage

<dl>
<dd>

<dl>
<dd>

```typescript
await client.runs.list();

```
</dd>
</dl>
</dd>
</dl>

#### ⚙️ Parameters

<dl>
<dd>

<dl>
<dd>

**request:** `Decisions.ListRunsRequest` 
    
</dd>
</dl>

<dl>
<dd>

**requestOptions:** `RunsClient.RequestOptions` 
    
</dd>
</dl>
</dd>
</dl>


</dd>
</dl>
</details>

<details><summary><code>client.runs.<a href="/src/api/resources/runs/client/Client.ts">get</a>({ ...params }) -> Decisions.Run</code></summary>
<dl>
<dd>

#### 📝 Description

<dl>
<dd>

<dl>
<dd>

The run's status, when it started and ended, the audio it received, and the request it evaluated. The run does not include the answers.
</dd>
</dl>
</dd>
</dl>

#### 🔌 Usage

<dl>
<dd>

<dl>
<dd>

```typescript
await client.runs.get({
    runId: "019a1f3c-7d2e-7b41-9c58-2e6f4a1d8b03"
});

```
</dd>
</dl>
</dd>
</dl>

#### ⚙️ Parameters

<dl>
<dd>

<dl>
<dd>

**request:** `Decisions.GetRunsRequest` 
    
</dd>
</dl>

<dl>
<dd>

**requestOptions:** `RunsClient.RequestOptions` 
    
</dd>
</dl>
</dd>
</dl>


</dd>
</dl>
</details>


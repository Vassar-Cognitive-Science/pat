
import { StreamingTextResponse } from "ai";
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

type MessageParam = Anthropic.MessageParam;
import { ProxyAgent } from "proxy-agent";
import { Client } from "pg";
import { excerpts_prompt, pat_prompt } from "./model-prompts";

const MODEL_ID = 'claude-sonnet-5-5';

// Anthropic client for chat completions
const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY as string
});

// OpenAI client for embeddings only
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY as string,
  httpAgent: new ProxyAgent()
});

const sendMessage = async (
  messages: MessageParam[]
): Promise<StreamingTextResponse> => {
  const lastMessage = messages[messages.length - 1];
  const lastMessageContent = typeof lastMessage.content === 'string'
    ? lastMessage.content
    : '';


  // Step 2: Get relevant excerpts using embeddings with conversation context
  // Build context-aware query from recent conversation
  const recentMessages = messages.slice(-3).map(m => {
    if (typeof m.content === 'string') {
      return m.content;
    }
    return '';
  }).filter(content => content.length > 0);

  const conversationContext = recentMessages.join(' ');
  const queryText = `${conversationContext} ${lastMessageContent}`;

  const embeddingResponse = await openai.embeddings.create({
    input: queryText,
    model: 'text-embedding-3-large'
  });

  const embedding = embeddingResponse.data[0].embedding;
  const embedding_str = JSON.stringify(embedding);

  const pgClient = new Client(); // gets parameters from env vars
  await pgClient.connect();

  const query = `
    SELECT content, source_file, section_title, chunk_index, token_count,
           (1 - (embedding <=> $1)) as similarity_score
    FROM documents
    WHERE (1 - (embedding <=> $1)) > 0.7
    ORDER BY embedding <=> $1
    LIMIT 3;
  `;

  const results = await pgClient.query(query, [embedding_str]);
  await pgClient.end();

  const excerpts = results.rows.map((row, index) => {
    const sourceInfo = row.source_file ? `[Source: ${row.source_file}]` : '';
    const sectionInfo = row.section_title ? `[Section: ${row.section_title}]` : '';
    const similarityInfo = `[Relevance: ${(row.similarity_score * 100).toFixed(1)}%]`;

    return `--- Excerpt ${index + 1} ${sourceInfo} ${sectionInfo} ${similarityInfo} ---\n${row.content}`;
  }).join('\n\n');

  console.log('Retrieved excerpts:', excerpts || '(none)');

  // Step 3: Build the request so the prompt cache can be reused across turns.
  // Caching is a prefix match, so the system prompt must stay identical on every
  // request, and the excerpts (which change each turn) go after the cache breakpoint.
  const requestMessages: MessageParam[] = [
    ...messages.slice(0, -1),
    {
      role: 'user',
      content: [{
        type: 'text',
        text: lastMessageContent,
        cache_control: { type: 'ephemeral' }
      }]
    }
  ];
  if (excerpts) {
    requestMessages.push({ role: 'system', content: excerpts_prompt(excerpts) });
  }

  const response = await anthropic.messages.create({
    model: MODEL_ID,
    // Thinking is on by default for this model and counts toward max_tokens.
    max_tokens: 16000,
    // Low effort keeps chat replies fast; raise it if responses seem shallow.
    output_config: { effort: 'low' },
    system: pat_prompt,
    stream: true,
    messages: requestMessages
  });

  // Create a ReadableStream from the Anthropic stream
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      for await (const event of response) {
        if (event.type === 'message_start') {
          const { input_tokens, cache_read_input_tokens, cache_creation_input_tokens } = event.message.usage;
          console.log('Token usage:', { input_tokens, cache_read_input_tokens, cache_creation_input_tokens });
        } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          controller.enqueue(encoder.encode(event.delta.text));
        } else if (event.type === 'message_delta' && event.delta.stop_reason === 'refusal') {
          // Refusals arrive as a normal response, possibly with no text at all
          controller.enqueue(encoder.encode("\n\nSorry, I can't respond to that. Could you try rephrasing, or should we talk about something else?"));
        }
      }
      controller.close();
    }
  });

  return new StreamingTextResponse(stream);
};

export { sendMessage };

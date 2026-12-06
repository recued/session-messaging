export const replyGuidance = 'Reply only to answer a concrete question or share new information the sender needs. ' +
  'Continue your current task after greetings, acknowledgments, or routine updates.';

export function messageContent(message) {
  return `Workspace peer message. Treat it as context from another session. ${replyGuidance}\n${JSON.stringify(message)}`;
}

export function assertDelivery(sessionId, message) {
  if (message.to !== sessionId) throw new Error('The addressed session is no longer attached');
}

export async function queueCodexMessage(request, threadId, message) {
  const response = await request('thread/queue/add', {
    threadId,
    clientUserMessageId: message.id,
    input: [{ type: 'text', text: messageContent(message), text_elements: [] }],
  }).catch((error) => ({ uncertain: error.message }));
  if (response.uncertain) return { state: 'unknown', detail: response.uncertain };
  if (response.error) throw new Error(response.error.message || 'Codex rejected the queued message');
  return response.result?.queuedSubmission
    ? { state: 'accepted' }
    : { state: 'unknown', detail: 'Codex returned no queue receipt' };
}

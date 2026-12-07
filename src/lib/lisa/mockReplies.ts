/**
 * Stage 1 mock replies for Lisa, shared by the `/api/lisa` adapter and the
 * widget's local dev fallback so the two can never drift apart.
 *
 * These are deterministic, public-copy-only stand-ins for the real response
 * that will later come from the server-side n8n workflow + approved knowledge
 * base. They contain no secrets and make no network calls.
 */

export const LISA_CONTACT_URL = "https://edward-kwinane.vercel.app/contact";

const EMPLOYMENT_PATTERN =
  /\b(job|jobs|hiring|hire|career|careers|vacancy|vacancies|employment|work for you|recruit|cv|resume|internship)\b/;
const CONTACT_PATTERN =
  /\b(contact|email|reach|talk to|speak to|get in touch|start a project|book|consult)\b/;
const SERVICES_PATTERN =
  /\b(service|services|offer|what can you do|what do you do|help with|build|work on)\b/;
const VOICE_PATTERN = /\b(voice|call|phone agent|phone|retell|vapi)\b/;
const RAG_PATTERN = /\b(rag|retrieval|knowledge base|documents|vector|search)\b/;
const CHATBOT_PATTERN = /\b(chatbot|chat bot|assistant|website chat|support bot)\b/;
const IDENTITY_PATTERN =
  /\b(who are you|what are you|are you edward|are you human|your name)\b/;
const PORTFOLIO_PATTERN =
  /\b(portfolio|projects|case study|case studies|examples|previous work)\b/;

export function generateMockReply(message: string): string {
  const lower = message.toLowerCase();

  if (EMPLOYMENT_PATTERN.test(lower)) {
    return `I can help with that. For employment enquiries, please use Edward Kwinane's contact page and select "Other" as the project type: ${LISA_CONTACT_URL}. If you'd like, I can also tell you about Edward's skills and the kind of work he does.`;
  }
  if (CONTACT_PATTERN.test(lower)) {
    return `For project enquiries, the best next step is to reach out through Edward's contact page: ${LISA_CONTACT_URL}. Share a bit about what you want to build and Edward can take it from there.`;
  }
  if (SERVICES_PATTERN.test(lower)) {
    return "Edward Kwinane designs and builds AI-native products from concept to production. His work includes AI voice agents, RAG systems, AI chatbots, AI agents, and rapid full-stack product development. If you have a specific project in mind, I can point you to the right next step.";
  }
  if (VOICE_PATTERN.test(lower)) {
    return `Edward builds AI voice agents that can handle real conversations and connect to business workflows. If you want to discuss a voice-agent project, you can reach him through the contact page: ${LISA_CONTACT_URL}.`;
  }
  if (RAG_PATTERN.test(lower)) {
    return `Edward builds RAG (retrieval-augmented generation) systems that let AI answer questions using approved knowledge sources. If you need a system like that, you can share your use case on the contact page: ${LISA_CONTACT_URL}.`;
  }
  if (CHATBOT_PATTERN.test(lower)) {
    return `Edward builds AI chatbots and assistants designed around clear scope and reliable behavior. This chat is a demo of that kind of experience. For a project enquiry, use the contact page: ${LISA_CONTACT_URL}.`;
  }
  if (IDENTITY_PATTERN.test(lower)) {
    return "I'm Lisa, Edward Kwinane's AI assistant. I can answer general questions about Edward's services and help direct you to the right next step. I can't impersonate Edward or make commitments on his behalf.";
  }
  if (PORTFOLIO_PATTERN.test(lower)) {
    return `You can explore Edward's work on the portfolio page of this site. It highlights AI-native products and systems he has built. If you'd like to discuss a similar project, the contact page is the best place to start: ${LISA_CONTACT_URL}.`;
  }
  return `I'm Lisa, Edward Kwinane's AI assistant. I can share general information about Edward's AI engineering and digital architecture work, including voice agents, RAG systems, AI chatbots, AI agents, and full-stack products. For project or employment enquiries, please use the contact page: ${LISA_CONTACT_URL}.`;
}

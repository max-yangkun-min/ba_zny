import { BladeProvider, ChatView, type ChatViewProps } from "@blade-hq/agent-react";

import { client } from "../blade";

export default function ChatSurface(props: ChatViewProps) {
  if (!client) return null;
  return (
    <BladeProvider client={client}>
      <link rel="stylesheet" href="/agent-chat.css" />
      <ChatView {...props} />
    </BladeProvider>
  );
}

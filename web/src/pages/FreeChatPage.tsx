import React from 'react';
import { FreeChatView } from '../components/FreeChatView';

export function FreeChatPage() {
  return (
    <div className="h-screen w-full flex flex-col overflow-hidden bg-surface">
      <FreeChatView variant="page" />
    </div>
  );
}

import type { SessionPanelSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-session-panel/client';
import type { ConversationHeaderActionOwnerProps, InputZone } from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client';
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client';
import type { DirectoryFlowOwnerProps } from '@deepseek-ai/dsh-client-ui-workspace/client';
import type { SessionId } from '@deepseek-ai/dsh-session/types';
import type { SnapshotSelectorHook, SlotCore } from '@deepseek-ai/dsh-client-ui-slots';
import type { SidebarSectionOwnerProps, SidebarSectionHookContext, SidebarSectionInjected } from '@deepseek-ai/dsh-client-ui-sidebar/client';
import type { UseSessions } from '@deepseek-ai/dsh-client-ui-session/client';
import type { UseSessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client';

/**
 * The published UI packages can resolve their type-only SlotMap imports
 * through a different pnpm peer instance when an older DSH plugin is present
 * in the workspace. Keep this small local convergence declaration tied to the
 * package contracts used by Worktree.
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.workspaces': {
      kind: 'single';
      scope: 'root';
      owner: SidebarSectionOwnerProps;
      hookContext: SidebarSectionHookContext;
      inject: SidebarSectionInjected;
    };
    'conversation.input.dock': { kind: 'list'; scope: 'session'; owner: InputZone };
    'conversation.session.header.actions': {
      kind: 'list';
      scope: 'session';
      owner: ConversationHeaderActionOwnerProps;
    };
    'conversation.session.header.utilities': {
      kind: 'list';
      scope: 'session';
      owner: ConversationHeaderActionOwnerProps;
    };
    'conversation.session.panel.section': { kind: 'list'; scope: 'session'; owner: SessionPanelSectionOwnerProps };
    'conversation.session.panel.section.actions': { kind: 'keyed'; scope: 'session' };
    'clutch.worktree.directoryFlow': { kind: 'single'; scope: 'root'; owner: DirectoryFlowOwnerProps };
    'shell.overlay': {
      kind: 'list';
      scope: 'root';
    };
    'settings.section': {
      kind: 'list';
      scope: 'root';
      owner: { close: () => void };
    };
    'settings.section.icon': {
      kind: 'list';
      scope: 'root';
      inline: true;
      owner: { size: number; active: boolean };
    };
  }

  interface GlobalStandardProps {
    useSessions: UseSessions;
    useSessionStatus: UseSessionStatus;
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>;
  }

  interface SessionStandardProps {
    sessionId: SessionId;
    useProjection: UseProjection;
  }
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    workingDirectory: string | null;
  }
}

/** Narrow runtime face used at the renderer compatibility boundary. */
export type WorktreeSlotRegistry = {
  readonly inject: (key: string, callback: () => (() => void) | Iterable<() => void>) => () => void;
  readonly register: SlotCore['register'];
};

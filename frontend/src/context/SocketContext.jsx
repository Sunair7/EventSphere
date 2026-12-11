import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { io }          from 'socket.io-client';
import { useQueryClient } from '@tanstack/react-query';
import toast           from 'react-hot-toast';
import { useAuth }     from '@/context/AuthContext';
import { getAccessToken } from '@/context/AuthContext';

// ─── Context ──────────────────────────────────────────────────────────────────
const SocketContext = createContext(null);

// ─── Namespace URLs ───────────────────────────────────────────────────────────
const SOCKET_URL = import.meta.env.VITE_SOCKET_URL || '';

const NSP = {
  booths:        `${SOCKET_URL}/booths`,
  chat:          `${SOCKET_URL}/chat`,
  notifications: `${SOCKET_URL}/notifications`,
};

// ─── Socket factory ───────────────────────────────────────────────────────────
const createSocket = (namespace) =>
  io(namespace, {
    autoConnect:        false,
    withCredentials:    true,
    transports:         ['websocket', 'polling'],
    reconnection:       true,
    reconnectionAttempts: 5,
    reconnectionDelay:  1500,
    reconnectionDelayMax: 8000,
    auth: (cb) => cb({ token: `Bearer ${getAccessToken()}` }),
  });

// ─── Provider ─────────────────────────────────────────────────────────────────
export function SocketProvider({ children }) {
  const { isAuth } = useAuth();

  // Namespace socket refs — stable across renders
  const boothSocketRef  = useRef(null);
  const chatSocketRef   = useRef(null);
  const notifySocketRef = useRef(null);

  // Connection status per namespace
  const [connected, setConnected] = useState({
    booths:        false,
    chat:          false,
    notifications: false,
  });

  // Listener registry per namespace: survives socket creation/teardown so
  // consumers that subscribe before connectAll (or across logins) still get events.
  const listenersRef = useRef({ booths: new Set(), chat: new Set(), notifications: new Set() });
  const joinedExposRef = useRef(new Set());
  const queryClient = useQueryClient();

  const subscribe = useCallback((key, socketRef, event, handler) => {
    const entry = { event, handler };
    listenersRef.current[key].add(entry);
    socketRef.current?.on(event, handler);
    return () => {
      listenersRef.current[key].delete(entry);
      socketRef.current?.off(event, handler);
    };
  }, []);

  // ── Connect all namespaces ──────────────────────────────────────────────────
  const connectAll = useCallback(() => {
    // Create socket instances on first connect; attach recorded listeners to new ones
    const ensure = (ref, key) => {
      if (ref.current) return;
      ref.current = createSocket(NSP[key]);
      listenersRef.current[key].forEach(({ event, handler }) => ref.current.on(event, handler));
    };
    ensure(boothSocketRef,  'booths');
    ensure(chatSocketRef,   'chat');
    ensure(notifySocketRef, 'notifications');

    const attachNamespace = (socketRef, key) => {
      const socket = socketRef.current;
      if (!socket || socket.connected) return;

      socket.on('connect', () => {
        setConnected((prev) => ({ ...prev, [key]: true }));
        // Rooms are lost on reconnect: rejoin
        if (key === 'booths') {
          joinedExposRef.current.forEach((expoId) => socket.emit('booth:join_expo', { expoId }));
        }
      });

      socket.on('disconnect', (reason) => {
        setConnected((prev) => ({ ...prev, [key]: false }));
        // If server closed the connection intentionally, don't reconnect
        if (reason === 'io server disconnect') socket.connect();
      });

      socket.on('connect_error', (err) => {
        // Token expired mid-session — auth interceptor will handle refresh
        if (err.message?.includes('SOCKET_AUTH_EXPIRED')) {
          // Re-auth happens in the next reconnect attempt via auth callback
          return;
        }
        console.warn(`[Socket:${key}] connection error:`, err.message);
      });

      socket.on('error', (err) => {
        console.warn(`[Socket:${key}] server error:`, err?.message);
      });

      socket.connect();
    };

    attachNamespace(boothSocketRef,  'booths');
    attachNamespace(chatSocketRef,   'chat');
    attachNamespace(notifySocketRef, 'notifications');
  }, []);

  // ── Disconnect all namespaces ───────────────────────────────────────────────
  const disconnectAll = useCallback(() => {
    [boothSocketRef, chatSocketRef, notifySocketRef].forEach((ref) => {
      if (ref.current) {
        ref.current.removeAllListeners();
        ref.current.disconnect();
        ref.current = null;
      }
    });

    setConnected({ booths: false, chat: false, notifications: false });
  }, []);

  // ── Connect on auth, disconnect on logout ───────────────────────────────────
  useEffect(() => {
    if (isAuth) {
      connectAll();
    } else {
      disconnectAll();
    }

    return () => {
      // On unmount only — don't disconnect on every render
    };
  }, [isAuth]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Notification toast handler ──────────────────────────────────────────────
  // Global handler — page-level handlers can override with more specific UI
  useEffect(() => {
    if (!isAuth) return;

    const handlers = {
      'notification:new': (payload) => {
        queryClient.invalidateQueries({ queryKey: ['notifications'] });
        if (payload?.type === 'booth_approved') {
          toast.success(payload.title || 'Your booth was approved!');
        } else if (payload?.type === 'booth_rejected') {
          toast.error(payload.title || 'Your booth reservation was not approved.');
        }
      },
      'notification:new_message': (payload) => {
        toast(`💬 New message: ${payload.preview}`, {
          duration: 5000,
          icon:     '✉️',
        });
      },
      'notification:application_approved': () => {
        toast.success('Your exhibitor application has been approved!');
      },
      'notification:application_rejected': () => {
        toast.error('Your exhibitor application was not approved. Please check your profile.');
      },
      'notification:session_live': (payload) => {
        toast(`🎙 "${payload.title}" is now live in ${payload.location}!`, {
          duration: 6000,
        });
      },
      'notification:session_cancelled': (payload) => {
        toast.error(`Session "${payload.title}" has been cancelled.`);
      },
      'notification:account_suspended': () => {
        toast.error('Your account has been suspended. Contact the organiser for assistance.', {
          duration: 8000,
        });
      },
    };

    const offs = Object.entries(handlers).map(([event, handler]) =>
      subscribe('notifications', notifySocketRef, event, handler)
    );

    return () => offs.forEach((off) => off());
  }, [isAuth, queryClient, subscribe]);

  // ─── Booth namespace helpers ───────────────────────────────────────────────
  const joinExpoFloorPlan = useCallback((expoId) => {
    joinedExposRef.current.add(expoId);
    // If not yet connected, the 'connect' handler emits the join
    if (boothSocketRef.current?.connected) {
      boothSocketRef.current.emit('booth:join_expo', { expoId });
    }
  }, []);

  const leaveExpoFloorPlan = useCallback((expoId) => {
    joinedExposRef.current.delete(expoId);
    boothSocketRef.current?.emit('booth:leave_expo', { expoId });
  }, []);

  const lockBoothOptimistic = useCallback((expoId, boothId) => {
    boothSocketRef.current?.emit('booth:lock_request', { expoId, boothId });
  }, []);

  const emitBoothStateUpdate = useCallback((payload) => {
    boothSocketRef.current?.emit('booth:state_update', payload);
  }, []);

  // ─── Chat namespace helpers ────────────────────────────────────────────────
  const joinExpoChat = useCallback((expoId) => {
    chatSocketRef.current?.emit('chat:join_expo', { expoId });
  }, []);

  const sendSocketMessage = useCallback((receiverId, content, tempId) => {
    chatSocketRef.current?.emit('chat:send_message', { receiverId, content, tempId });
  }, []);

  const sendTypingStart = useCallback((receiverId) => {
    chatSocketRef.current?.emit('chat:typing_start', { receiverId });
  }, []);

  const sendTypingStop = useCallback((receiverId) => {
    chatSocketRef.current?.emit('chat:typing_stop', { receiverId });
  }, []);

  const markMessagesRead = useCallback((senderId) => {
    chatSocketRef.current?.emit('chat:mark_read', { senderId });
  }, []);

  // ─── Event subscription helpers ────────────────────────────────────────────
  // Pages subscribe to specific events and clean up on unmount via useEffect.
  // Returns an unsubscribe function for use in cleanup.

  const onBoothEvent = useCallback(
    (event, handler) => subscribe('booths', boothSocketRef, event, handler), [subscribe]);

  const onChatEvent = useCallback(
    (event, handler) => subscribe('chat', chatSocketRef, event, handler), [subscribe]);

  const onNotifyEvent = useCallback(
    (event, handler) => subscribe('notifications', notifySocketRef, event, handler), [subscribe]);

  // ─── Context value ─────────────────────────────────────────────────────────
  const value = useMemo(() => ({
    // Connection status
    connected,
    isBoothConnected:  connected.booths,
    isChatConnected:   connected.chat,
    isNotifyConnected: connected.notifications,

    // Raw socket refs (escape hatch for complex page-level handling)
    boothSocket:  boothSocketRef,
    chatSocket:   chatSocketRef,
    notifySocket: notifySocketRef,

    // Booth helpers
    joinExpoFloorPlan,
    leaveExpoFloorPlan,
    lockBoothOptimistic,
    emitBoothStateUpdate,

    // Chat helpers
    joinExpoChat,
    sendSocketMessage,
    sendTypingStart,
    sendTypingStop,
    markMessagesRead,

    // Subscription helpers
    onBoothEvent,
    onChatEvent,
    onNotifyEvent,
  }), [
    connected,
    joinExpoFloorPlan,
    leaveExpoFloorPlan,
    lockBoothOptimistic,
    emitBoothStateUpdate,
    joinExpoChat,
    sendSocketMessage,
    sendTypingStart,
    sendTypingStop,
    markMessagesRead,
    onBoothEvent,
    onChatEvent,
    onNotifyEvent,
  ]);

  return (
    <SocketContext.Provider value={value}>
      {children}
    </SocketContext.Provider>
  );
}

// ─── Hook ─────────────────────────────────────────────────────────────────────
export function useSocket() {
  const context = useContext(SocketContext);

  if (!context) {
    throw new Error('useSocket must be used within a <SocketProvider>.');
  }

  return context;
}

export default SocketContext;
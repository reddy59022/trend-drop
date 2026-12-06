import React, { createContext, useContext, useEffect, useState } from 'react';
import { io } from 'socket.io-client';
import { useAuth } from './AuthContext';
import { getSocketBaseURL } from '../services/native';

// A rejected token is permanent for this session: reconnecting re-sends the
// same credentials the server just refused, forever.
const AUTH_ERROR = /invalid token|unauthoriz|jwt|token (?:expired|invalid)|authentication/i;

const SocketContext = createContext(null);

export const SocketProvider = ({ children }) => {
  const { user, token } = useAuth();
  const [socket, setSocket] = useState(null);
  const [connected, setConnected] = useState(false);

  // Key the connection on identity, not object identity: updateProfile/
  // updateAvatar swap in a fresh user object, and depending on the whole
  // object would tear down and rebuild the socket on every profile edit.
  const userId = user ? (user._id || user.id || null) : null;

  useEffect(() => {
    if (!userId || !token) return;
    const s = io(getSocketBaseURL(), {
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
    });
    s.on('connect', () => setConnected(true));
    s.on('disconnect', () => setConnected(false));
    s.on('connect_error', (err) => {
      console.warn('Socket connection error:', err.message);
      setConnected(false);
      // The server may refuse with a structured payload (data.code /
      // data.message) instead of a message on the error itself; matching only
      // err.message missed those refusals and reconnected forever.
      const refusal = [err?.message, err?.data?.message, err?.data?.code]
        .filter(Boolean)
        .join(' ');
      if (AUTH_ERROR.test(refusal)) {
        // Stop the reconnect loop; the auth layer signs the user in again with
        // a fresh token, which rebuilds this effect.
        s.disconnect();
      }
    });
    setSocket(s);
    return () => {
      s.disconnect();
      setSocket(null);
      setConnected(false);
    };
  }, [userId, token]);

  return (
    <SocketContext.Provider value={{ socket, connected }}>
      {children}
    </SocketContext.Provider>
  );
};

export const useSocket = () => {
  const context = useContext(SocketContext);
  if (!context) throw new Error('useSocket must be used within a SocketProvider');
  return context;
};
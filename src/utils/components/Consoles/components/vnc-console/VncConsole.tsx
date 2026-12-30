import { type FC, memo, useEffect, useRef } from 'react';

import RFBCreate from '@novnc/novnc/lib/rfb';
import { getLogging, initLogging } from '@novnc/novnc/lib/util/logging';

import { INSECURE, SECURE } from '../../utils/constants';
import { isConnectionEncrypted } from '../../utils/utils';
import {
  ConsoleState,
  HTTP,
  HTTPS,
  VNC_CONSOLE_TYPE,
  WS_PROTOCOL,
  WSS,
} from '../utils/ConsoleConsts';
import { type ConsoleComponentState } from '../utils/types';
import { bindRfbActions } from './bindActions';
import { ALL_SESSIONS, AUTO_CONNECT, USER_CONNECT, WARN } from './utils/constants';
import { notifyParentAboutDisconnect } from './utils/notifyAboutDisconnect';
import * as utils from './utils/util';
import { type RFB, type RfbSession, type VncConsoleProps } from './utils/VncConsoleTypes';
import vncLogger from './VncLogger';

import './vnc-console.scss';

export const VncConsole: FC<VncConsoleProps> = ({
  basePath,
  scaleViewport = true,
  setState,
  viewOnly = false,
  vncLogLevel = false,
}) => {
  const rfbRef = useRef<RfbSession[]>([]);
  const staticRenderLocationRef = useRef(null);
  const sessionRef = useRef(0);
  const setVncState = (
    producer: (state: ConsoleComponentState) => Partial<ConsoleComponentState>,
  ): void =>
    setState((oldState) =>
      oldState.type === VNC_CONSOLE_TYPE ? { ...oldState, ...producer(oldState) } : oldState,
    );
  const log = (...args: unknown[]): void => vncLogger.log(vncLogLevel, ...args, rfbRef.current);

  // render should be called once
  // eslint-disable-next-line react-hooks/refs -- component renders once by design
  log(`[VncConsole] render. Active session ${sessionRef.current}.`);

  const disconnect = (sessionID: number, sourceLabel: string): void =>
    utils.disconnect({ log, rfbRefs: rfbRef, sessionID, sessionRef, setVncState, sourceLabel });

  const connect = async (sourceLabel: string, preserveSession = true): Promise<void> => {
    setVncState(() => ({ state: ConsoleState.Connecting }));
    const sessionID = ++sessionRef.current;
    // prevent disconnect for old session to interact with current connection attempt
    const isMySession = (): boolean => sessionID === sessionRef.current;

    const isEncrypted = isConnectionEncrypted();
    const path = `${basePath}/vnc`;
    const port = window.location.port || (isEncrypted ? SECURE : INSECURE);
    const endpoint = { hostname: window.location.hostname, path, port };
    const testUrl = utils.buildUrl({
      ...endpoint,
      preserveSession: true,
      protocol: isEncrypted ? HTTPS : HTTP,
    });
    // Avoid rejected WebSocket upgrades, which can trigger Firefox's connection backoff.
    if (preserveSession) {
      const result = await utils.checkVncSession(testUrl);
      if (!isMySession()) return;
      if (result !== 'unknown') {
        notifyParentAboutDisconnect({
          forbidden: result === 'forbidden',
          log,
          sessionAlreadyInUse: sourceLabel === USER_CONNECT && result === 'inUse',
          sessionRef,
          setVncState,
          sourceLabel,
          targetSession: sessionID,
        });
        return;
      }
    }
    const connectUrl = utils.buildUrl({
      ...endpoint,
      preserveSession,
      protocol: isEncrypted ? WSS : WS_PROTOCOL,
    });
    const rfbInst = new RFBCreate(staticRenderLocationRef.current, connectUrl) as RFB;
    rfbInst.addEventListener('connect', () => {
      log(`[VncConsole][${sourceLabel}] connect id=${sessionID} currentId=${sessionRef.current}`);
      isMySession() && setVncState(() => ({ state: ConsoleState.Connected }));
    });
    rfbInst.addEventListener('disconnect', () => disconnect(sessionID, 'disconnectEvent'));

    // noVNC's public API (disconnect event) does not expose error codes.
    // To detect specific WebSocket close codes we need to add our own callback.
    // The original callback will be called inside the wrapper.
    // Note that clean-up is not affected (will be performed by rfb as before).
    const rfbSocketClose = rfbInst._socketClose.bind(rfbInst);
    rfbInst._sock.on('close', (args) => {
      // 1006 code === connection was closed abnormally (according to the WS protocol)
      // triggered by 5xx HTTP server error
      // kubevirt API server is not closing the connection gracefully
      // so "standard" disconnect will also trigger this code
      const abnormalDisconnect = args.code === 1006;
      const isConnecting = rfbInst?._rfbConnectionState === 'connecting';
      const isUserConnect = sourceLabel === USER_CONNECT;

      if (abnormalDisconnect && isConnecting && isUserConnect) {
        log(
          `[VncConsole] abnormal disconnect id=${sessionID} currentId=${sessionRef.current}`,
          args,
        );
        // tag the session by adding a testUrl
        // that information can be later retrieved in the disconnect even handler
        rfbRef.current =
          rfbRef.current?.map(
            (session): RfbSession => ({
              ...session,
              testUrl: session.sessionID === sessionID ? testUrl : session.testUrl,
            }),
          ) ?? [];
      }
      // continue standard disconnect flow
      // wait for the disconnect event being triggered
      rfbSocketClose(args);
    });

    rfbInst.viewOnly = viewOnly;
    rfbInst.scaleViewport = scaleViewport;

    rfbRef.current = [{ rfb: rfbInst, sessionID }, ...rfbRef.current];

    setVncState((prev) => ({
      actions: {
        ...prev.actions,
        sendCtrlAltDel: rfbInst.sendCtrlAltDel?.bind(rfbInst),
        ...bindRfbActions(rfbInst),
      },
    }));
  };

  // auto-connect only on first load
  useEffect(() => {
    if (rfbRef.current?.length) {
      log(`[VncConsole] Session queue dirty on initialization.`, rfbRef.current);
      return;
    }

    if (getLogging() !== vncLogLevel) {
      initLogging(vncLogLevel || WARN);
    }
    log(`[VncConsole] auto-connect. Active session ${sessionRef.current}.`);
    // Invalidate pending checks even when no RFB instance exists yet.
    const stop = (unmount = false): void => {
      const sessionID = ++sessionRef.current;
      disconnect(unmount ? ALL_SESSIONS : sessionID, unmount ? 'useEffect' : 'action');
    };
    const userConnect = (preserveSession?: boolean): void => {
      void connect(USER_CONNECT, preserveSession);
    };
    setVncState((prev) => ({
      actions: {
        ...prev.actions,
        connect: userConnect,
        disconnect: (): void => stop(),
      },
    }));
    void connect(AUTO_CONNECT);
    // assumption: the parent keeps the object tree stable
    // and prevents re-creating this component (the render is called once)
    // Thanks to that the the cleanup is launched only when the parent is unmounted
    // At this point we don't notify the parent and can just close all sessions
    return (): void => stop(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- intentional mount-only effect
  }, []);

  return <div className={'vnc-container'} ref={staticRenderLocationRef} />;
};

export default memo(VncConsole);

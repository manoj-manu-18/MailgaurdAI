import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { LandingPage } from './pages/LandingPage';
import { DashboardPage } from './pages/DashboardPage';
import { ThreatDashboardPage } from './pages/ThreatDashboardPage';
import { ThreatDetailPage } from './pages/ThreatDetailPage';
import { EmailAnalysisPlayground } from './pages/EmailAnalysisPlayground';
import { AnalyticsPage } from './pages/AnalyticsPage';
import { FeedbackPage } from './pages/FeedbackPage';
import { ConnectedAccountsPage } from './pages/ConnectedAccountsPage';
import { SettingsPage } from './pages/SettingsPage';
import { SystemHealthPage } from './pages/SystemHealthPage';
import { ResearchPage } from './pages/ResearchPage';
import { ToastNotificationContainer, ToastItem } from './components/ToastNotification';
import { ThreatAnalysis, UserProfile, GmailAccountState, NotificationItem, SystemSettings } from './types';
import { playThreatAlertSound } from './utils/sound';
import { isEmbeddedPreview, isOriginMismatch } from './utils/runtimeEnv';

export const App: React.FC = () => {
  const [activeView, setActiveView] = useState<string>(() => {
    if (typeof window !== 'undefined' && window.location.pathname === '/connected-accounts') {
      return 'connected-accounts';
    }
    return 'dashboard';
  });
  const [previousView, setPreviousView] = useState<string>('dashboard');
  const [threats, setThreats] = useState<ThreatAnalysis[]>([]);
  const [selectedThreat, setSelectedThreat] = useState<ThreatAnalysis | null>(null);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [gmailAccount, setGmailAccount] = useState<GmailAccountState | null>(null);
  const [oauthError, setOauthError] = useState<{
    error: string;
    description: string;
    title?: string;
    source?: 'google' | 'backend' | 'browser';
    resolution?: string[];
    consoleUrl?: string;
    consoleLabel?: string;
    exactValue?: string;
    exactValueLabel?: string;
    httpStatus?: number;
  } | null>(null);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [highlightThreats, setHighlightThreats] = useState<boolean>(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const alertedThreatIdsRef = useRef<Set<string>>(new Set());
  const [settings, setSettings] = useState<SystemSettings>({
    riskThresholds: { critical: 81, high: 61, medium: 41, low: 21 },
    autoQuarantine: false,
    dataRetentionDays: 30,
    enableSoundAlerts: true
  });

  // Toggle sound with preview chime and AudioContext unlock
  const handleToggleSound = () => {
    setSoundEnabled(prev => {
      const next = !prev;
      if (next) {
        playThreatAlertSound('TEST_CHIME', 75);
      }
      return next;
    });
  };

  const addThreatToast = (threat: ThreatAnalysis) => {
    const isCritical = threat.riskScore.severity === 'CRITICAL';
    const isHigh = threat.riskScore.severity === 'HIGH';

    const newToast: ToastItem = {
      id: `toast-${threat.id}-${Date.now()}`,
      title: isCritical
        ? 'Critical Threat Detected — Review Required'
        : isHigh
        ? 'High-Risk Email Flagged'
        : 'Suspicious Email Detected',
      description: `${threat.email.subject || 'Threat detected'} from ${threat.email.sender.email}`,
      severity: threat.riskScore.severity,
      riskScore: threat.riskScore.overallScore,
      threatId: threat.id,
      timestamp: Date.now()
    };

    setToasts(prev => [newToast, ...prev.slice(0, 3)]); // Keep at most 4 toasts visible

    // Trigger brief visual highlight on threat counter/card
    setHighlightThreats(true);
    setTimeout(() => {
      setHighlightThreats(false);
    }, 2800);
  };

  const handleDismissToast = (id: string) => {
    setToasts(prev => prev.filter(t => t.id !== id));
  };

  const handleInspectToastThreat = (threatId: string) => {
    const threat = threats.find(t => t.id === threatId);
    if (threat) {
      handleSelectThreat(threat);
    }
  };

  // Fetch initial system data
  const loadInitialData = async () => {
    try {
      // 1. Fetch Threats
      const resThreats = await fetch('/api/threats');
      if (resThreats.ok) {
        const data = await resThreats.json();
        const initialThreats: ThreatAnalysis[] = data.threats || [];
        setThreats(initialThreats);
        // Seed already-loaded threats so initial page load does not sound spam
        initialThreats.forEach(t => alertedThreatIdsRef.current.add(t.id));
      }

      // 2. Fetch Accounts
      const resAccount = await fetch('/api/gmail/account');
      if (resAccount.ok) {
        const data = await resAccount.json();
        setGmailAccount(data.account || null);
      }

      // 3. Fetch Settings
      const resSettings = await fetch('/api/settings');
      if (resSettings.ok) {
        const data = await resSettings.json();
        if (data.settings) setSettings(data.settings);
      }

      // Mock user profile
      setUser({
        id: 'usr-admin-01',
        email: 'hemasrinivasreddy263@gmail.com',
        name: 'Cybersecurity Officer',
        role: 'SOC Security Lead'
      });

    } catch (err) {
      console.warn('Initial data load warning:', err);
    }
  };

  const handleAnalyzeRecentEmailsRef = useRef<((scope?: 'INBOX' | 'SPAM' | 'ALL') => Promise<any>) | null>(null);

  useEffect(() => {
    loadInitialData();

    // Listen for OAuth completion message from popup window
    const handleOAuthMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) {
        return;
      }
      if (event.data && event.data.type === 'GMAIL_OAUTH_SUCCESS') {
        console.log('[MailGuard AI] Real Gmail OAuth authorized successfully for:', event.data.email);
        setOauthError(null);
        await loadInitialData();
        // Automatically trigger live inbox retrieval for 30 newest emails
        if (handleAnalyzeRecentEmailsRef.current) {
          handleAnalyzeRecentEmailsRef.current('INBOX');
        }
      } else if (event.data && event.data.type === 'GMAIL_OAUTH_ERROR') {
        const errorType = event.data.error || 'Authorization Failed';
        const errorDesc = event.data.description || 'Unable to connect Gmail account.';
        console.warn('[MailGuard AI] OAuth authorization error received:', errorType, errorDesc);

        setOauthError({
          error: errorType,
          description: errorDesc,
          title: event.data.title || undefined,
          source: event.data.source === 'google' || event.data.source === 'backend' || event.data.source === 'browser'
            ? event.data.source
            : undefined,
          resolution: Array.isArray(event.data.resolution) ? event.data.resolution : undefined,
          consoleUrl: event.data.consoleUrl || undefined,
          consoleLabel: event.data.consoleLabel || undefined,
          exactValue: event.data.exactValue || undefined,
          exactValueLabel: event.data.exactValueLabel || undefined,
          httpStatus: typeof event.data.httpStatus === 'number' ? event.data.httpStatus : undefined
        });

        const errorToast: ToastItem = {
          id: `toast-err-${Date.now()}`,
          title: event.data.title || `OAuth Error: ${errorType}`,
          description: errorDesc,
          severity: 'HIGH',
          riskScore: 75,
          threatId: 'oauth-error',
          timestamp: Date.now()
        };
        setToasts(prev => [errorToast, ...prev.slice(0, 3)]);
      }
    };

    // If redirected directly back to /connected-accounts?status=success (non-popup fallback), clean URL and sync
    if (typeof window !== 'undefined' && window.location.pathname === '/connected-accounts') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('status') === 'success') {
        window.history.replaceState({}, '', '/connected-accounts');
        setOauthError(null);
        setTimeout(() => {
          if (handleAnalyzeRecentEmailsRef.current) {
            handleAnalyzeRecentEmailsRef.current('INBOX');
          }
        }, 400);
      } else if (params.get('error')) {
        const errCode = params.get('error') || 'oauth_error';
        const errDesc = params.get('description') || 'Google OAuth authorization did not complete.';
        window.history.replaceState({}, '', '/connected-accounts');
        setOauthError({
          error: errCode,
          description: errDesc,
          source: errCode === 'missing' || errCode === 'expired' || errCode === 'consumed' || errCode === 'mismatched' ? 'backend' : 'google'
        });
      }
    }

    window.addEventListener('message', handleOAuthMessage);
    return () => {
      window.removeEventListener('message', handleOAuthMessage);
      if (popupPollRef.current) {
        clearInterval(popupPollRef.current);
        popupPollRef.current = null;
      }
    };
  }, []);

  // Handler: Select a threat to inspect
  const handleSelectThreat = (threat: ThreatAnalysis) => {
    setPreviousView(activeView);
    setSelectedThreat(threat);
    setActiveView('threat-detail');
  };

  // Handler: Approve threat action (MOVE TO SPAM / QUARANTINE)
  const handleApproveThreat = async (threatId: string) => {
    try {
      const res = await fetch(`/api/threats/${threatId}/approve`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.threat) {
        setThreats(prev => prev.map(t => t.id === threatId ? data.threat : t));
        if (selectedThreat?.id === threatId) {
          setSelectedThreat(data.threat);
        }
        if (soundEnabled) {
          playThreatAlertSound('ACTION_SUCCESS', 80);
        }
      } else {
        if (soundEnabled) {
          playThreatAlertSound('ACTION_ERROR', 80);
        }
        const msg = data.error || 'Failed to execute Gmail Spam/Quarantine action.';
        setToasts(prev => [{
          id: `toast-action-err-${Date.now()}`,
          title: 'Gmail Action Failed',
          description: msg,
          severity: 'HIGH',
          riskScore: 75,
          threatId,
          timestamp: Date.now()
        }, ...prev.slice(0, 3)]);
      }
    } catch (err: any) {
      console.error('Approve error:', err);
      if (soundEnabled) {
        playThreatAlertSound('ACTION_ERROR', 80);
      }
      const msg = 'Network or server error while executing Gmail action: ' + (err?.message || 'Unknown error');
      setToasts(prev => [{
        id: `toast-action-err-${Date.now()}`,
        title: 'Gmail Action Error',
        description: msg,
        severity: 'HIGH',
        riskScore: 75,
        threatId,
        timestamp: Date.now()
      }, ...prev.slice(0, 3)]);
    }
  };

  // Handler: Reject threat action (MARK SAFE)
  const handleRejectThreat = async (threatId: string) => {
    try {
      const res = await fetch(`/api/threats/${threatId}/reject`, { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.threat) {
        setThreats(prev => prev.map(t => t.id === threatId ? data.threat : t));
        if (selectedThreat?.id === threatId) {
          setSelectedThreat(data.threat);
        }
        if (soundEnabled) {
          playThreatAlertSound('ACTION_SAFE', 80);
        }
      } else {
        if (soundEnabled) {
          playThreatAlertSound('ACTION_ERROR', 80);
        }
        const msg = data.error || 'Failed to execute Gmail Mark Safe action.';
        setToasts(prev => [{
          id: `toast-action-err-${Date.now()}`,
          title: 'Gmail Action Failed',
          description: msg,
          severity: 'HIGH',
          riskScore: 75,
          threatId,
          timestamp: Date.now()
        }, ...prev.slice(0, 3)]);
      }
    } catch (err: any) {
      console.error('Reject error:', err);
      if (soundEnabled) {
        playThreatAlertSound('ACTION_ERROR', 80);
      }
      const msg = 'Network or server error while executing Gmail action: ' + (err?.message || 'Unknown error');
      setToasts(prev => [{
        id: `toast-action-err-${Date.now()}`,
        title: 'Gmail Action Error',
        description: msg,
        severity: 'HIGH',
        riskScore: 75,
        threatId,
        timestamp: Date.now()
      }, ...prev.slice(0, 3)]);
    }
  };

  // Handler: Submit Feedback
  const handleSubmitFeedback = async (threatId: string, label: string, notes: string) => {
    const current = threats.find(t => t.id === threatId);
    try {
      await fetch(`/api/threats/${threatId}/feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threatId,
          userAssignedLabel: label,
          userNotes: notes,
          notes,
          originalPrediction: current?.primaryThreat || 'UNKNOWN',
          originalRiskScore: current?.riskScore?.overallScore || 0,
          isCorrect: current?.primaryThreat === label
        })
      });
    } catch (err) {
      console.error('Feedback error:', err);
    }
  };

  // Handler: Analyze Custom Email in Demo Playground
  const handleAnalyzeCustom = async (customData: any): Promise<ThreatAnalysis> => {
    try {
      const res = await fetch('/api/analyze/custom', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(customData)
      });
      const data = await res.json();
      const newThreat: ThreatAnalysis = data.analysis;

      setThreats(prev => [newThreat, ...prev]);
      alertedThreatIdsRef.current.add(newThreat.id);

      // Add to notifications and toast
      if (newThreat.riskScore.severity !== 'SAFE') {
        const notif: NotificationItem = {
          id: `notif-${Date.now()}`,
          threatId: newThreat.id,
          subject: newThreat.email.subject,
          senderEmail: newThreat.email.sender.email,
          severity: newThreat.riskScore.severity,
          threatType: newThreat.primaryThreat,
          riskScore: newThreat.riskScore.overallScore,
          timestamp: new Date().toISOString(),
          read: false
        };
        setNotifications(prev => [notif, ...prev]);
        addThreatToast(newThreat);

        if (soundEnabled) {
          if (newThreat.riskScore.severity === 'CRITICAL') {
            playThreatAlertSound('CRITICAL_THREAT', 90);
          } else if (newThreat.riskScore.severity === 'HIGH') {
            playThreatAlertSound('HIGH_THREAT', 85);
          } else {
            playThreatAlertSound('SECURITY_PING', 80);
          }
        }
      } else if (soundEnabled) {
        playThreatAlertSound('ACTION_SAFE', 75);
      }

      return newThreat;
    } catch (err) {
      console.error('Custom analysis error:', err);
      if (soundEnabled) {
        playThreatAlertSound('ACTION_ERROR', 80);
      }
      throw err;
    }
  };

  const isConnectingOAuthRef = useRef(false);
  const popupPollRef = useRef<number | null>(null);

  // Handler: Connect Gmail via Real OAuth
  const handleConnectGmail = async () => {
    if (isConnectingOAuthRef.current) return;
    isConnectingOAuthRef.current = true;

    const inEmbeddedPreview = isEmbeddedPreview();
    let popup: Window | null = null;

    // 1. Open blank popup synchronously on user gesture (guarded for sandboxed iframes)
    const width = 600;
    const height = 700;
    const left = Math.max(0, (window.screen?.width || 1024) / 2 - width / 2);
    const top = Math.max(0, (window.screen?.height || 768) / 2 - height / 2);

    try {
      popup = window.open(
        'about:blank',
        'gmail_oauth_popup',
        `width=${width},height=${height},top=${top},left=${left},scrollbars=yes,resizable=yes`
      );
    } catch {
      popup = null;
    }

    const safeClosePopup = () => {
      try {
        if (popup && !popup.closed) popup.close();
      } catch {
        // Ignore cross-origin/sandbox close errors
      }
    };

    try {
      const res = await fetch('/api/gmail/auth', { credentials: 'include' });
      const data = await res.json();

      if (!res.ok || data.error) {
        safeClosePopup();
        setOauthError({
          error: 'oauth_init_failed',
          title: 'Backend OAuth Initialization Failed',
          source: 'backend',
          description: data.error || 'Failed to initiate Gmail connection.',
          httpStatus: res.status
        });
        return;
      }

      const hostedOrigin = typeof data.origin === 'string' ? data.origin : '';
      if (inEmbeddedPreview && hostedOrigin && isOriginMismatch(hostedOrigin)) {
        safeClosePopup();
        setOauthError({
          error: 'preview_iframe_origin_mismatch',
          title: 'Open Hosted App in a Browser Tab for Gmail OAuth',
          source: 'browser',
          description: `Google OAuth cannot safely complete inside Google AI Studio's embedded Preview because the Preview origin (${window.location.origin}) differs from the hosted application origin (${hostedOrigin}).`,
          resolution: [
            'Open the hosted application URL below directly in a normal Chrome tab.',
            'Navigate to Connected Accounts and click "Authorize & Connect Gmail" there.',
            'All existing Gmail OAuth security checks, scopes, and redirect URIs remain active on the hosted app.'
          ],
          exactValue: hostedOrigin,
          exactValueLabel: 'Hosted Application URL'
        });
        return;
      }

      const authUrl = typeof data.url === 'string' ? data.url : '';
      const hasValidGoogleAuthUrl = authUrl.startsWith('https://accounts.google.com/') && authUrl.includes('state=');

      if (!hasValidGoogleAuthUrl) {
        safeClosePopup();
        setOauthError({
          error: 'invalid_auth_url',
          title: 'Backend Generated Invalid OAuth URL',
          source: 'backend',
          description: 'Server returned an invalid Google OAuth authorization URL (missing state or invalid endpoint).'
        });
        return;
      }

      let popupOpen = false;
      try {
        popupOpen = Boolean(popup && !popup.closed);
      } catch {
        popupOpen = false;
      }

      if (popup && popupOpen) {
        setOauthError(null);
        try {
          popup.location.href = authUrl;
        } catch {
          safeClosePopup();
          setOauthError({
            error: 'preview_iframe_restricted',
            title: 'Embedded Preview Restricted Google OAuth Popup',
            source: 'browser',
            description: 'The embedded Preview iframe blocked redirecting the Google sign-in popup. Open the hosted application directly in a normal browser tab to connect Gmail.',
            resolution: [
              'Open the hosted application URL below directly in Chrome.',
              'Go to Connected Accounts and click "Authorize & Connect Gmail".'
            ],
            exactValue: hostedOrigin || window.location.origin,
            exactValueLabel: 'Hosted Application URL'
          });
          return;
        }

        // Poll popup closure in case Google's COOP policy severs window.opener
        if (popupPollRef.current) {
          clearInterval(popupPollRef.current);
        }
        const pollStartedAt = Date.now();
        popupPollRef.current = window.setInterval(async () => {
          let isClosed = false;
          try {
            isClosed = popup ? popup.closed : true;
          } catch {
            // If cross-origin/COOP prevents reading popup.closed, stop polling safely on timeout
            isClosed = false;
          }

          if (isClosed || Date.now() - pollStartedAt > 15 * 60 * 1000) {
            if (popupPollRef.current) {
              clearInterval(popupPollRef.current);
              popupPollRef.current = null;
            }
            try {
              const acctRes = await fetch('/api/gmail/account', { credentials: 'include' });
              if (acctRes.ok) {
                const acctData = await acctRes.json();
                if (acctData.account?.isConnected) {
                  setGmailAccount(acctData.account);
                  setOauthError(null);
                }
              }
            } catch {
              // Ignore silent refresh errors
            }
          }
        }, 800);
      } else {
        // Popup was blocked by browser or embedded iframe sandbox policy
        setOauthError({
          error: inEmbeddedPreview ? 'preview_popup_blocked' : 'popup_blocked',
          title: inEmbeddedPreview
            ? 'Embedded Preview Blocked Google Sign-In Popup'
            : 'Browser Blocked Google Sign-In Popup',
          source: 'browser',
          description: inEmbeddedPreview
            ? 'Google AI Studio\'s embedded Preview iframe cannot open the Google OAuth popup reliably. Open the hosted application directly in a normal Chrome tab to connect Gmail.'
            : 'Browser popup was blocked. Please enable popups for this site in your browser address bar to allow Google OAuth sign-in.',
          resolution: inEmbeddedPreview
            ? [
                'Open the hosted application URL below directly in a normal Chrome tab.',
                'Go to Connected Accounts and click "Authorize & Connect Gmail".'
              ]
            : [
                'Click the popup-blocked icon in your browser address bar and choose "Always allow pop-ups and redirects".',
                'Click "Authorize & Connect Gmail" again.'
              ],
          exactValue: hostedOrigin || window.location.origin,
          exactValueLabel: 'Hosted Application URL'
        });
      }
    } catch (err: any) {
      safeClosePopup();
      console.error('Connect Gmail error:', err);
      setOauthError({
        error: 'network_error',
        title: 'Network Error Contacting Server',
        source: 'backend',
        description: 'Network error connecting to Gmail OAuth endpoint.'
      });
    } finally {
      setTimeout(() => {
        isConnectingOAuthRef.current = false;
      }, 1500);
    }
  };

  // Handler: Disconnect Gmail
  const handleDisconnectGmail = async () => {
    try {
      const res = await fetch('/api/gmail/disconnect', { method: 'POST' });
      if (res.ok) {
        const data = await res.json();
        setGmailAccount(data.account);
        await loadInitialData();
      }
    } catch (err) {
      console.error('Disconnect Gmail error:', err);
    }
  };

  // Handler: Analyze Recent Emails from Real Gmail (Inbox, Spam, or Both)
  const handleAnalyzeRecentEmails = async (scope: 'INBOX' | 'SPAM' | 'ALL' = 'INBOX') => {
    try {
      const res = await fetch('/api/gmail/analyze-recent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope })
      });
      const data = await res.json();

      if (!res.ok || data.error) {
        if (soundEnabled) {
          playThreatAlertSound('ACTION_ERROR', 80);
        }
        if (data.errorCode) {
          setOauthError({
            error: data.errorCode,
            description: data.error || 'Failed to analyze recent messages.',
            title: data.title,
            source: data.source,
            resolution: Array.isArray(data.resolution) ? data.resolution : undefined,
            consoleUrl: data.consoleUrl,
            consoleLabel: data.consoleLabel,
            exactValue: data.exactValue,
            exactValueLabel: data.exactValueLabel,
            httpStatus: res.status
          });
        }
        return { success: false, error: data.error || 'Failed to analyze recent messages.' };
      }

      if (data.account) {
        setGmailAccount(data.account);
      }

      // Refresh threats list
      const resThreats = await fetch('/api/threats');
      if (resThreats.ok) {
        const tData = await resThreats.json();
        const updatedThreats: ThreatAnalysis[] = tData.threats || [];
        setThreats(updatedThreats);

        // Find newly retrieved threats that haven't triggered sound yet
        const newUnseen = updatedThreats.filter(t => !alertedThreatIdsRef.current.has(t.id));
        newUnseen.forEach(t => alertedThreatIdsRef.current.add(t.id));

        const nonSafeThreats = newUnseen.filter(t => t.riskScore.severity !== 'SAFE');

        // Show toast for newly detected threat
        if (nonSafeThreats.length > 0) {
          addThreatToast(nonSafeThreats[0]);
        }

        if (soundEnabled) {
          const hasCritical = newUnseen.some(t => t.riskScore.severity === 'CRITICAL');
          const hasHigh = newUnseen.some(t => t.riskScore.severity === 'HIGH');
          const hasMedium = newUnseen.some(t => t.riskScore.severity === 'MEDIUM');

          if (hasCritical) {
            playThreatAlertSound('CRITICAL_THREAT', 90);
          } else if (hasHigh) {
            playThreatAlertSound('HIGH_THREAT', 85);
          } else if (hasMedium) {
            playThreatAlertSound('SECURITY_PING', 80);
          } else {
            // Clean safe sync
            playThreatAlertSound('ACTION_SAFE', 75);
          }
        }
      }

      return {
        success: true,
        count: data.summary?.analyzedCount ?? data.analyzedCount ?? 0,
        threats: data.threats || []
      };
    } catch (err: any) {
      console.error('Analyze recent error:', err);
      if (soundEnabled) {
        playThreatAlertSound('ACTION_ERROR', 80);
      }
      return { success: false, error: err.message || 'Network error fetching emails.' };
    }
  };

  handleAnalyzeRecentEmailsRef.current = handleAnalyzeRecentEmails;

  // Handler: Update Settings
  const handleUpdateSettings = async (newSettings: Partial<SystemSettings>) => {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newSettings)
      });
      if (res.ok) {
        const data = await res.json();
        setSettings(data.settings);
      }
    } catch (err) {
      console.error('Update settings error:', err);
    }
  };

  // Determine whether Real Gmail mode is active
  const isRealGmailMode = Boolean(gmailAccount?.isConnected);

  return (
    <div className="min-h-screen bg-[#080b11] text-slate-100 flex flex-col font-sans selection:bg-blue-600 selection:text-white">
      
      {/* Professional SOC Toast Alerts Container */}
      <ToastNotificationContainer
        toasts={toasts}
        onDismiss={handleDismissToast}
        onInspect={handleInspectToastThreat}
      />

      {/* Top Header */}
      <Navbar
        user={user}
        gmailAccount={gmailAccount}
        notifications={notifications}
        soundEnabled={soundEnabled}
        onToggleSound={handleToggleSound}
        onNavigate={setActiveView}
        onRefreshData={loadInitialData}
        activeView={activeView}
        isRealGmailMode={isRealGmailMode}
      />

      {/* Main Layout Body */}
      <div className="flex-1 flex max-w-7xl w-full mx-auto">
        
        {/* Left Sidebar Navigation */}
        <Sidebar
          activeView={activeView}
          onNavigate={setActiveView}
          threatsCount={threats.filter(t => t.riskScore.severity !== 'SAFE').length}
        />

        {/* Right Content Area with Global Page Transition (Fade + Slight Upward Movement, 180ms) */}
        <main className="flex-1 p-3.5 sm:p-5 lg:p-6 overflow-y-auto">
          <AnimatePresence mode="wait">
            <motion.div
              key={activeView}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18, ease: 'easeOut' }}
              className="w-full"
            >
              {activeView === 'landing' && (
                <LandingPage onNavigate={setActiveView} />
              )}

              {activeView === 'dashboard' && (
                <DashboardPage
                  threats={threats}
                  onSelectThreat={handleSelectThreat}
                  onNavigate={setActiveView}
                  isRealGmailMode={isRealGmailMode}
                  gmailAccount={gmailAccount}
                  onAnalyzeRecent={handleAnalyzeRecentEmails}
                  notifications={notifications}
                  highlightThreats={highlightThreats}
                />
              )}

              {activeView === 'threats' && (
                <ThreatDashboardPage
                  threats={threats}
                  onSelectThreat={handleSelectThreat}
                  isRealGmailMode={isRealGmailMode}
                  gmailAccount={gmailAccount}
                />
              )}

              {activeView === 'threat-detail' && (
                <ThreatDetailPage
                  threat={selectedThreat}
                  onBack={() => setActiveView(previousView === 'threats' ? 'threats' : 'dashboard')}
                  onApprove={handleApproveThreat}
                  onReject={handleRejectThreat}
                  onSubmitFeedback={handleSubmitFeedback}
                />
              )}

              {activeView === 'demo' && (
                <EmailAnalysisPlayground
                  onAnalyzeCustom={handleAnalyzeCustom}
                  onSelectThreat={handleSelectThreat}
                  soundEnabled={soundEnabled}
                />
              )}

              {activeView === 'analytics' && (
                <AnalyticsPage threats={threats} />
              )}

              {activeView === 'feedback' && (
                <FeedbackPage />
              )}

              {activeView === 'connected-accounts' && (
                <ConnectedAccountsPage
                  account={gmailAccount}
                  onConnect={handleConnectGmail}
                  onDisconnect={handleDisconnectGmail}
                  onAnalyzeRecent={handleAnalyzeRecentEmails}
                  oauthError={oauthError}
                  onClearOAuthError={() => setOauthError(null)}
                />
              )}

              {activeView === 'health' && (
                <SystemHealthPage />
              )}

              {activeView === 'research' && (
                <ResearchPage />
              )}

              {activeView === 'settings' && (
                <SettingsPage
                  settings={settings}
                  onUpdateSettings={handleUpdateSettings}
                  soundEnabled={soundEnabled}
                  onToggleSound={handleToggleSound}
                />
              )}
            </motion.div>
          </AnimatePresence>
        </main>

      </div>

    </div>
  );
};

export default App;

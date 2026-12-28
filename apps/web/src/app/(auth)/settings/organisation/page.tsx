'use client';

import { useState, useEffect, Suspense } from 'react';
import { useRouter } from 'next/navigation';
import { SessionGuard } from '@/components/features/auth/SessionGuard';
import { HeaderNav } from '@/components/layout/HeaderNav';
import { Footer } from '@/components/layout/Footer';
import { getApiUrl } from '@/lib/api';
import { formatDateTime } from '@/lib/date-utils';
import { applyBrandingCssVariables } from '@/lib/branding';
import { BRANDING_UPDATED_EVENT } from '@/components/features/branding/BrandingProvider';

interface OrganisationProfile {
  id: string;
  name: string;
  slug: string;
  status: string;
  planType?: string;
  sessionTimeoutMinutes: number;
  mfaRequired: boolean;
  createdAt: string;
}

interface UsageSummary {
  organisationId: string;
  organisationName: string;
  storageQuotaBytes: string;
  storageUsedBytes: string;
  storageUsagePercent: number;
  maxDocuments: number;
  documentCount: number;
  documentUsagePercent: number;
  maxUsers: number;
  activeUsersCount: number;
  pendingInvitationsCount: number;
  isStorageNearLimit: boolean;
  isStorageLimitReached: boolean;
  isDocumentLimitReached: boolean;
}

interface ComplianceSettings {
  allowedEsignStandards?: string[];
  requireReauthBeforeSigning: boolean;
  signatureReasonRequired: boolean;
  documentRetentionDays: number;
  preferredSigningAlgorithm?: string;
  preferredTsaProvider?: string;
}

interface MemberItem {
  id: string;
  name?: string;
  email: string;
  role: string;
  status: 'active' | 'suspended' | string;
  isPrimary: boolean;
  joinedAt: string;
}

interface InvitationItem {
  id: string;
  email: string;
  role: string;
  status: string;
  createdAt: string;
  expiresAt: string;
}

interface TeamItem {
  id: string;
  name: string;
  description?: string;
  lead?: { name?: string; email: string };
  members?: { user: { id: string; name?: string; email: string } }[];
}

interface CustomRoleItem {
  id: string;
  name: string;
  description?: string;
  permissions: string[];
}

interface DomainItem {
  id: string;
  domain: string;
  verificationToken: string;
  status: string;
  verifiedAt?: string;
}

interface AuditLogItem {
  id: string;
  action: string;
  resourceType: string;
  resourceId: string;
  user?: { name?: string; email: string };
  createdAt: string;
}

interface JoinRequestItem {
  id: string;
  status: string;
  createdAt: string;
  user?: { name?: string | null; email: string };
}

type OrgTab =
  | 'general'
  | 'branding'
  | 'notifications'
  | 'members'
  | 'teams'
  | 'roles'
  | 'domains'
  | 'audit'
  | 'usage'
  | 'compliance';

function OrganisationSettingsContent() {
  const router = useRouter();

  const [activeTab, setActiveTab] = useState<OrgTab>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tabParam = params.get('tab');
      const validTabs: OrgTab[] = [
        'general',
        'branding',
        'notifications',
        'members',
        'teams',
        'roles',
        'domains',
        'audit',
        'usage',
        'compliance',
      ];
      if (tabParam && validTabs.includes(tabParam as OrgTab)) {
        return tabParam as OrgTab;
      }
    }
    return 'general';
  });

  // Loading & Feedback
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [message, setMessage] = useState<string>('');
  const [error, setError] = useState<string>('');

  // General & Branding State
  const [org, setOrg] = useState<OrganisationProfile | null>(null);
  const [name, setName] = useState<string>('');
  const [sessionTimeout, setSessionTimeout] = useState<number>(15);
  const [mfaRequired, setMfaRequired] = useState<boolean>(false);

  const [logoUrl, setLogoUrl] = useState<string>('');
  const [primaryColor, setPrimaryColor] = useState<string>('#ba0000');
  const [secondaryColor, setSecondaryColor] = useState<string>('#1e293b');
  const [companyAddress, setCompanyAddress] = useState<string>('');
  const [defaultSenderName, setDefaultSenderName] = useState<string>('');
  const [emailFooterText, setEmailFooterText] = useState<string>('');

  // Notification Preferences & Triggers (INK-114)
  const [notificationSettings, setNotificationSettings] = useState<{
    sendReminders: boolean;
    reminderFrequencyDays: number;
    sendExpiryWarnings: boolean;
    sendCompletionEmails: boolean;
    customFooterText: string;
  }>({
    sendReminders: true,
    reminderFrequencyDays: 3,
    sendExpiryWarnings: true,
    sendCompletionEmails: true,
    customFooterText: '',
  });
  const [isSavingNotifications, setIsSavingNotifications] = useState<boolean>(false);

  // Sub-story Features Data
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [compliance, setCompliance] = useState<ComplianceSettings>({
    allowedEsignStandards: ['ESIGN', 'eIDAS_SES'],
    requireReauthBeforeSigning: false,
    signatureReasonRequired: false,
    documentRetentionDays: 365,
  });

  const [members, setMembers] = useState<MemberItem[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState<boolean>(false);
  const [isExportingAudit, setIsExportingAudit] = useState<boolean>(false);
  const [verifyingDomainId, setVerifyingDomainId] = useState<string | null>(null);

  const [invitations, setInvitations] = useState<InvitationItem[]>([]);
  const [inviteEmail, setInviteEmail] = useState<string>('');
  const [inviteRole, setInviteRole] = useState<string>('user');

  const [teams, setTeams] = useState<TeamItem[]>([]);
  const [teamName, setTeamName] = useState<string>('');
  const [teamDesc, setTeamDesc] = useState<string>('');
  const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
  const [addingMemberTeamId, setAddingMemberTeamId] = useState<string | null>(null);
  const [selectedMemberToAdd, setSelectedMemberToAdd] = useState<string>('');
  const [isManagingTeamMember, setIsManagingTeamMember] = useState<boolean>(false);

  const [roles, setRoles] = useState<CustomRoleItem[]>([]);
  const [roleName, setRoleName] = useState<string>('');
  const [roleDesc, setRoleDesc] = useState<string>('');
  const [selectedPerms, setSelectedPerms] = useState<string[]>(['document:read']);

  const [domains, setDomains] = useState<DomainItem[]>([]);
  const [newDomain, setNewDomain] = useState<string>('');

  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);
  const [auditPage, setAuditPage] = useState<number>(1);
  const [auditTotal, setAuditTotal] = useState<number>(0);
  const [auditTotalPages, setAuditTotalPages] = useState<number>(1);
  const [isLoadingAudit, setIsLoadingAudit] = useState<boolean>(false);

  const [complianceRetentionDays, setComplianceRetentionDays] = useState<number>(30);
  const [complianceStandards, setComplianceStandards] = useState<string[]>(['ESIGN']);
  const [requireReauth, setRequireReauth] = useState<boolean>(false);
  const [signatureReason, setSignatureReason] = useState<boolean>(false);
  const [preferredSigningAlgorithm, setPreferredSigningAlgorithm] = useState<string>('ML_DSA_65');
  const [preferredTsaProvider, setPreferredTsaProvider] = useState<string>('BEATQUANTUM_CNSA');

  const [showDeleteAccountModal, setShowDeleteAccountModal] = useState<boolean>(false);
  const [deleteAccountPassword, setDeleteAccountPassword] = useState<string>('');
  const [deleteAccountError, setDeleteAccountError] = useState<string>('');
  const [isDeletingAccount, setIsDeletingAccount] = useState<boolean>(false);

  const [userOrgs, setUserOrgs] = useState<{ id: string; name: string; role: string }[]>([]);
  const [upgradeCompanyName, setUpgradeCompanyName] = useState<string>('');
  const [isUpgrading, setIsUpgrading] = useState<boolean>(false);

  // INK-318: Role and Administrator Management States
  const [userRole, setUserRole] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const stored = localStorage.getItem('graphsign_user_role');
      if (stored && stored !== 'member') return stored;
      const token =
        localStorage.getItem('graphsign_session_token') || localStorage.getItem('token');
      if (token) {
        try {
          const parts = token.split('.');
          if (parts[1]) {
            const p = JSON.parse(atob(parts[1]));
            if (p.role) {
              localStorage.setItem('graphsign_user_role', p.role);
              return p.role;
            }
          }
        } catch {}
      }
      return stored || 'member';
    }
    return 'member';
  });
  const isAdmin = userRole === 'org_admin' || userRole === 'super_admin' || userRole === 'admin';

  const [workspaceAdmins, setWorkspaceAdmins] = useState<
    Array<{ id: string; name: string | null; email: string; role: string }>
  >([]);
  const [showContactAdminModal, setShowContactAdminModal] = useState<boolean>(false);
  const [showPromoteModal, setShowPromoteModal] = useState<boolean>(false);
  const [promoteTargetUserId, setPromoteTargetUserId] = useState<string | null>(null);
  const [promotePassword, setPromotePassword] = useState<string>('');
  const [promoteError, setPromoteError] = useState<string>('');
  const [isPromoting, setIsPromoting] = useState<boolean>(false);

  const [domainPolicy, setDomainPolicy] = useState<'admin_approval' | 'automatic' | 'disabled'>(
    'admin_approval',
  );
  const [isSavingDomainPolicy, setIsSavingDomainPolicy] = useState<boolean>(false);
  const [joinRequests, setJoinRequests] = useState<JoinRequestItem[]>([]);

  function checkAdminOrWarn(): boolean {
    if (!isAdmin) {
      if (typeof window !== 'undefined') {
        const token =
          localStorage.getItem('graphsign_session_token') || localStorage.getItem('token');
        if (token) {
          try {
            const parts = token.split('.');
            if (parts[1]) {
              const p = JSON.parse(atob(parts[1]));
              if (p.role === 'org_admin' || p.role === 'super_admin' || p.role === 'admin') {
                localStorage.setItem('graphsign_user_role', p.role);
                setUserRole(p.role);
                return true;
              }
            }
          } catch {}
        }
      }
      setError(
        'Only an organisation admin can change this setting. Please contact your workspace administrator.',
      );
      return false;
    }
    return true;
  }

  function initiatePromoteToAdmin(userId: string) {
    if (!checkAdminOrWarn()) return;
    setPromoteTargetUserId(userId);
    setPromotePassword('');
    setPromoteError('');
    setShowPromoteModal(true);
  }

  async function handleConfirmPromote(e: React.FormEvent) {
    e.preventDefault();
    if (!promoteTargetUserId) return;
    setIsPromoting(true);
    setPromoteError('');
    try {
      const token = localStorage.getItem('graphsign_session_token') || '';
      const apiUrl = getApiUrl();
      const res = await fetch(
        `${apiUrl}/api/v1/organisations/members/${promoteTargetUserId}/role`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ role: 'org_admin', password: promotePassword }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.message || 'Failed to promote member.');
      }
      setShowPromoteModal(false);
      setMessage('Member successfully promoted to Administrator.');
      fetchMembers();
    } catch (err: unknown) {
      const errObj = err as Error;
      setPromoteError(errObj.message || 'Promotion failed.');
    } finally {
      setIsPromoting(false);
    }
  }

  async function handleSaveDomainPolicy(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    setIsSavingDomainPolicy(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') || '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/me/onboarding-policy`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ policy: domainPolicy }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.message || 'Failed to update policy.');
      }
      setMessage('Domain onboarding policy updated successfully.');
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message || 'Failed to update domain onboarding policy.');
    } finally {
      setIsSavingDomainPolicy(false);
    }
  }

  async function handleReviewJoinRequest(requestId: string, decision: 'approve' | 'reject') {
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') || '';
      const apiUrl = getApiUrl();
      const res = await fetch(
        `${apiUrl}/api/v1/organisations/me/join-requests/${requestId}/review`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ decision }),
        },
      );
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.message || 'Failed to process join request.');
      }
      setMessage(`Join request ${decision}d successfully.`);
      setJoinRequests((prev) => prev.filter((r) => r.id !== requestId));
      fetchMembers();
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message || 'Failed to process join request.');
    }
  }

  async function handleUpgradeToTeams(e?: React.FormEvent) {
    if (e) e.preventDefault();
    setIsUpgrading(true);
    setError('');
    setMessage('');
    try {
      const token =
        localStorage.getItem('graphsign_session_token') || localStorage.getItem('token') || '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/me/upgrade-to-teams`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ companyName: upgradeCompanyName || undefined }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error?.message || data?.message || 'Upgrade failed.');
      }

      if (data.token) {
        localStorage.setItem('graphsign_session_token', data.token);
        localStorage.setItem('graphsign_plan_type', 'teams');
        localStorage.setItem('graphsign_user_role', data.role || 'org_admin');
      }

      setOrg((prev) =>
        prev ? { ...prev, planType: 'teams', name: data.organisationName || prev.name } : null,
      );
      setMessage(
        '🎉 Workspace successfully upgraded to Teams Plan! Role management and collaboration features are now unlocked.',
      );
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message ?? 'Failed to upgrade workspace.');
    } finally {
      setIsUpgrading(false);
    }
  }

  // Auto-dismiss banners after timeout (UI-02)
  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => setMessage(''), 5000);
    return () => clearTimeout(timer);
  }, [message]);

  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(''), 8000);
    return () => clearTimeout(timer);
  }, [error]);

  const handleTabSwitch = (tabId: typeof activeTab) => {
    setActiveTab(tabId);
    setMessage('');
    setError('');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tabId);
      window.history.replaceState({}, '', url.toString());
    }
  };

  // Fetch Organisation Data
  useEffect(() => {
    async function loadData() {
      try {
        setIsLoading(true);
        const token = localStorage.getItem('graphsign_session_token') ?? '';
        const userId = localStorage.getItem('graphsign_user_id') ?? '';
        const apiUrl = getApiUrl();
        const headers = { Authorization: `Bearer ${token}`, 'x-user-id': userId };

        const [
          resOrg,
          resBranding,
          resUsage,
          resComp,
          resInv,
          resTeams,
          resRoles,
          resDom,
          resAudit,
          resUserOrgs,
          resNotifs,
          resMembers,
          resAdmins,
          resJoinRequests,
        ] = await Promise.all([
          fetch(`${apiUrl}/api/v1/organisations/me`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/branding`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/usage`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/compliance`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/invitations`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/teams`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/roles`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/domains`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/audit-logs?page=1&limit=10`, { headers }).catch(
            () => null,
          ),
          fetch(`${apiUrl}/api/v1/organisations/my-organisations`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/notifications`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/members`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/admins`, { headers }).catch(() => null),
          fetch(`${apiUrl}/api/v1/organisations/me/join-requests`, { headers }).catch(() => null),
        ]);

        if (resOrg?.ok) {
          const data = await resOrg.json();
          setOrg(data);
          setName(data.name ?? '');
          setSessionTimeout(data.sessionTimeoutMinutes ?? 15);
          setMfaRequired(data.mfaRequired ?? false);
          setDomainPolicy(data.domainOnboardingPolicy ?? 'admin_approval');
        }

        if (resBranding?.ok) {
          const data = await resBranding.json();
          setLogoUrl(data.logoUrl ?? '');
          setPrimaryColor(data.primaryColor ?? '#ba0000');
          setSecondaryColor(data.secondaryColor ?? '#1e293b');
          setCompanyAddress(data.companyAddress ?? '');
          setDefaultSenderName(data.defaultSenderName ?? '');
          setEmailFooterText(data.emailFooterText ?? '');
        }

        if (resNotifs?.ok) {
          const data = await resNotifs.json();
          setNotificationSettings({
            sendReminders: data.sendReminders ?? true,
            reminderFrequencyDays: data.reminderFrequencyDays ?? 3,
            sendExpiryWarnings: data.sendExpiryWarnings ?? true,
            sendCompletionEmails: data.sendCompletionEmails ?? true,
            customFooterText: data.customFooterText ?? '',
          });
        }

        if (resUsage?.ok) setUsage(await resUsage.json());
        if (resComp?.ok) {
          const compData = await resComp.json();
          setCompliance(compData);
          setComplianceRetentionDays(compData.documentRetentionDays ?? 30);
          setComplianceStandards(compData.allowedEsignStandards ?? ['ESIGN']);
          setRequireReauth(compData.requireReauthBeforeSigning ?? false);
          setSignatureReason(compData.signatureReasonRequired ?? false);
          setPreferredSigningAlgorithm(compData.preferredSigningAlgorithm ?? 'ML_DSA_65');
          setPreferredTsaProvider(compData.preferredTsaProvider ?? 'BEATQUANTUM_CNSA');
        }
        if (resInv?.ok) {
          const data = await resInv.json();
          setInvitations(Array.isArray(data) ? data : []);
        }
        if (resTeams?.ok) setTeams(await resTeams.json());
        if (resRoles?.ok) setRoles(await resRoles.json());
        if (resDom?.ok) setDomains(await resDom.json());
        if (resAudit?.ok) {
          const data = await resAudit.json();
          setAuditLogs(data.logs ?? []);
          setAuditTotal(data.total ?? 0);
          setAuditPage(data.page ?? 1);
          setAuditTotalPages(data.totalPages ?? 1);
        }
        if (resUserOrgs?.ok) setUserOrgs(await resUserOrgs.json());
        if (resMembers?.ok) {
          const membersData = await resMembers.json();
          setMembers(Array.isArray(membersData) ? membersData : []);
        }
        if (resAdmins?.ok) {
          const adminsData = await resAdmins.json();
          setWorkspaceAdmins(Array.isArray(adminsData) ? adminsData : []);
          const curUserId = localStorage.getItem('graphsign_user_id') ?? '';
          if (
            Array.isArray(adminsData) &&
            adminsData.some((a: { id?: string }) => a.id === curUserId)
          ) {
            localStorage.setItem('graphsign_user_role', 'org_admin');
            setUserRole('org_admin');
          }
        }
        if (resJoinRequests?.ok) {
          const joinData = await resJoinRequests.json();
          setJoinRequests(Array.isArray(joinData) ? joinData : []);
        }
      } catch {
        setError('Failed to load organisation settings.');
      } finally {
        setIsLoading(false);
      }
    }

    loadData();
  }, []);

  // Active Workspace Members (FR-014)
  async function fetchMembers() {
    setIsLoadingMembers(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const userId = localStorage.getItem('graphsign_user_id') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/me/members`, {
        headers: { Authorization: `Bearer ${token}`, 'x-user-id': userId },
      });
      if (res.ok) {
        const data = await res.json();
        setMembers(Array.isArray(data) ? data : []);
      }
    } catch {
      setError('Failed to fetch organisation members.');
    } finally {
      setIsLoadingMembers(false);
    }
  }

  async function handleToggleMemberStatus(targetUserId: string, currentStatus: string) {
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const nextStatus = currentStatus === 'suspended' ? 'active' : 'suspended';
      const res = await fetch(`${apiUrl}/api/v1/organisations/me/members/${targetUserId}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ status: nextStatus }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setMembers((prev) =>
          prev.map((m) => (m.id === targetUserId ? { ...m, status: nextStatus } : m)),
        );
        setMessage(`Member status updated to ${nextStatus}.`);
      } else {
        setError(data?.error?.message ?? 'Failed to update member status.');
      }
    } catch {
      setError('Failed to update member status.');
    }
  }

  async function handleRemoveMember(targetUserId: string, memberEmail: string) {
    if (!checkAdminOrWarn()) return;
    if (!confirm(`Are you sure you want to remove ${memberEmail} from this organisation?`)) {
      return;
    }
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/me/members/${targetUserId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setMembers((prev) => prev.filter((m) => m.id !== targetUserId));
        setMessage('Member removed from organisation.');
      } else {
        setError(data?.error?.message ?? 'Failed to remove member.');
      }
    } catch {
      setError('Failed to remove member.');
    }
  }

  // Audit Logs Export (FR-014 CSV & JSON)
  async function handleExportAudit(format: 'csv' | 'json') {
    setIsExportingAudit(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(
        `${apiUrl}/api/v1/organisations/me/audit-logs/export?format=${format}`,
        {
          headers: { Authorization: `Bearer ${token}` },
        },
      );
      if (res.ok) {
        const blob = await res.blob();
        const downloadUrl = window.URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = downloadUrl;
        link.download = `audit-logs-${org?.slug || 'export'}.${format}`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        window.URL.revokeObjectURL(downloadUrl);
        setMessage(`Audit logs exported as ${format.toUpperCase()} successfully.`);
      } else {
        const data = await res.json().catch(() => null);
        setError(data?.error?.message ?? 'Failed to export audit logs.');
      }
    } catch {
      setError('Failed to export audit logs.');
    } finally {
      setIsExportingAudit(false);
    }
  }

  // Custom Domain Verification (FR-014)
  async function handleVerifyDomain(domainId: string) {
    setVerifyingDomainId(domainId);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/domains/${domainId}/verify`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        setDomains((prev) =>
          prev.map((d) =>
            d.id === domainId
              ? { ...d, status: 'verified', verifiedAt: new Date().toISOString() }
              : d,
          ),
        );
        setMessage(data?.message || 'Domain verified successfully.');
      } else {
        setError(
          data?.error?.message ??
            'Domain DNS verification failed. Please ensure the TXT record has propagated.',
        );
      }
    } catch {
      setError('Failed to verify domain.');
    } finally {
      setVerifyingDomainId(null);
    }
  }

  // Fetch Paginated Audit Logs (10 per page)
  async function fetchAuditLogs(page: number) {
    setIsLoadingAudit(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const userId = localStorage.getItem('graphsign_user_id') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(
        `${apiUrl}/api/v1/organisations/me/audit-logs?page=${page}&limit=10`,
        {
          headers: { Authorization: `Bearer ${token}`, 'x-user-id': userId },
        },
      );
      if (res.ok) {
        const data = await res.json();
        setAuditLogs(data.logs ?? []);
        setAuditTotal(data.total ?? 0);
        setAuditPage(data.page ?? page);
        setAuditTotalPages(data.totalPages ?? 1);
      }
    } catch {
      setError('Failed to fetch audit logs.');
    } finally {
      setIsLoadingAudit(false);
    }
  }

  // Save Compliance Settings (Retention 1-365 days)
  async function handleSaveCompliance(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    setIsSaving(true);
    setMessage('');
    setError('');

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();

      const res = await fetch(`${apiUrl}/api/v1/organisations/me/compliance`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          documentRetentionDays: Number(complianceRetentionDays),
          allowedEsignStandards: complianceStandards,
          requireReauthBeforeSigning: requireReauth,
          signatureReasonRequired: signatureReason,
          preferredSigningAlgorithm,
          preferredTsaProvider,
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          data?.error?.message || data?.message || 'Failed to save compliance settings.',
        );
      }

      setMessage(data.message ?? 'Compliance settings updated successfully.');
      setCompliance((prev) => ({
        ...prev,
        documentRetentionDays: Number(complianceRetentionDays),
        allowedEsignStandards: complianceStandards,
        requireReauthBeforeSigning: requireReauth,
        signatureReasonRequired: signatureReason,
        preferredSigningAlgorithm,
        preferredTsaProvider,
      }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to update compliance settings.';
      setError(msg);
    } finally {
      setIsSaving(false);
    }
  }

  // Permanent Account Deletion (GDPR Right to Erasure)
  async function handleDeleteAccount(e: React.FormEvent) {
    e.preventDefault();
    if (!deleteAccountPassword) return;

    setIsDeletingAccount(true);
    setDeleteAccountError('');

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();

      const res = await fetch(`${apiUrl}/api/v1/auth/delete-account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ password: deleteAccountPassword }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(
          data?.error?.message ||
            data?.message ||
            'Failed to delete account. Please verify your password and try again.',
        );
      }

      localStorage.clear();
      router.push('/login?notice=account_deleted');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to delete account.';
      setDeleteAccountError(msg);
      setIsDeletingAccount(false);
    }
  }

  // Save General Settings
  async function handleSaveGeneral(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    setIsSaving(true);
    setMessage('');
    setError('');

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();

      const res = await fetch(`${apiUrl}/api/v1/organisations/me/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name, sessionTimeoutMinutes: Number(sessionTimeout), mfaRequired }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error?.message ?? 'Save failed.');
      setMessage(data.message ?? 'Settings saved.');
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message ?? 'Unable to save settings.');
    } finally {
      setIsSaving(false);
    }
  }

  // Save Branding
  async function handleSaveBranding(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    setIsSaving(true);
    setMessage('');
    setError('');

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();

      const res = await fetch(`${apiUrl}/api/v1/organisations/me/branding`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          logoUrl: logoUrl || null,
          primaryColor: primaryColor || null,
          secondaryColor: secondaryColor || null,
          companyAddress: companyAddress || null,
          defaultSenderName: defaultSenderName || null,
          emailFooterText: emailFooterText || null,
        }),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error?.message ?? 'Save branding failed.');
      setMessage('Organisation branding saved successfully.');

      applyBrandingCssVariables({
        primaryColor,
        secondaryColor,
        logoUrl,
        defaultSenderName,
        companyAddress,
        emailFooterText,
      });

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent(BRANDING_UPDATED_EVENT, {
            detail: {
              primaryColor: primaryColor || null,
              secondaryColor: secondaryColor || null,
              logoUrl: logoUrl || null,
              defaultSenderName: defaultSenderName || null,
              companyAddress: companyAddress || null,
              emailFooterText: emailFooterText || null,
            },
          }),
        );
      }
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message ?? 'Unable to save branding.');
    } finally {
      setIsSaving(false);
    }
  }

  // Save Notification Trigger Preferences (INK-114)
  async function handleSaveNotifications(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    setIsSavingNotifications(true);
    setMessage('');
    setError('');

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();

      const res = await fetch(`${apiUrl}/api/v1/organisations/me/notifications`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(notificationSettings),
      });

      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.error?.message ?? 'Save notification settings failed.');
      setMessage('Organisation notification trigger settings updated successfully.');
    } catch (err: unknown) {
      const errObj = err as Error;
      setError(errObj.message ?? 'Unable to save notification settings.');
    } finally {
      setIsSavingNotifications(false);
    }
  }

  // Send Invitation (INK-56)
  async function handleInviteMember(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/invitations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ email: inviteEmail, role: inviteRole }),
      });
      const data = await res.json();
      if (res.ok) {
        setInvitations([data, ...invitations]);
        setInviteEmail('');
        setMessage('Member invitation sent via email.');
      } else {
        setError(data?.error?.message ?? 'Failed to send invitation.');
      }
    } catch {
      setError('Failed to send invitation.');
    }
  }

  // Resend Invitation
  async function handleResendInvitation(invId: string) {
    try {
      const token =
        localStorage.getItem('graphsign_session_token') || localStorage.getItem('token') || '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/invitations/${invId}/resend`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        setMessage('Member invitation resent successfully via email.');
      } else {
        const data = await res.json().catch(() => null);
        setError(data?.error?.message ?? 'Failed to resend invitation.');
      }
    } catch {
      setError('Failed to resend invitation.');
    }
  }

  // Soft Delete Org (INK-51)
  async function handleDeleteOrg() {
    if (!checkAdminOrWarn()) return;
    if (
      !confirm(
        'Are you sure you want to delete this organisation? It will be retained for 30 days before permanent deletion.',
      )
    )
      return;

    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/me`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });

      if (res.ok) {
        setMessage('Organisation soft-deleted. Retained for 30 days.');
        setTimeout(() => (window.location.href = '/login'), 2000);
      }
    } catch {
      setError('Failed to delete organisation.');
    }
  }

  // Create Team (INK-52)
  async function handleCreateTeam(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/teams`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: teamName, description: teamDesc }),
      });
      const data = await res.json();
      if (res.ok) {
        setTeams([...teams, data]);
        setTeamName('');
        setTeamDesc('');
        setMessage('Team created successfully.');
      } else {
        setError(data?.error?.message ?? 'Failed to create team.');
      }
    } catch {
      setError('Failed to create team.');
    }
  }

  // Add Member to Team (INK-53)
  async function handleAddTeamMember(teamId: string, userId: string) {
    if (!checkAdminOrWarn()) return;
    if (!userId) return;
    setIsManagingTeamMember(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/teams/${teamId}/members`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        // Refresh team list to get updated member association
        const teamRes = await fetch(`${apiUrl}/api/v1/organisations/teams`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (teamRes.ok) setTeams(await teamRes.json());
        setSelectedMemberToAdd('');
        setAddingMemberTeamId(null);
        setMessage('Member added to team successfully.');
      } else {
        setError(data?.error?.message ?? 'Failed to add member to team.');
      }
    } catch {
      setError('Failed to add member to team.');
    } finally {
      setIsManagingTeamMember(false);
    }
  }

  // Remove Member from Team (INK-53)
  async function handleRemoveTeamMember(teamId: string, userId: string) {
    if (!checkAdminOrWarn()) return;
    setIsManagingTeamMember(true);
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/teams/${teamId}/members/${userId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => null);
      if (res.ok) {
        const teamRes = await fetch(`${apiUrl}/api/v1/organisations/teams`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (teamRes.ok) setTeams(await teamRes.json());
        setMessage('Member removed from team successfully.');
      } else {
        setError(data?.error?.message ?? 'Failed to remove member from team.');
      }
    } catch {
      setError('Failed to remove member from team.');
    } finally {
      setIsManagingTeamMember(false);
    }
  }

  // Create Custom Role (INK-55)
  async function handleCreateCustomRole(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/roles`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ name: roleName, description: roleDesc, permissions: selectedPerms }),
      });
      const data = await res.json();
      if (res.ok) {
        setRoles([...roles, data]);
        setRoleName('');
        setRoleDesc('');
        setMessage('Custom role created successfully.');
      } else {
        setError(data?.error?.message ?? 'Failed to create role.');
      }
    } catch {
      setError('Failed to create custom role.');
    }
  }

  // Add Domain (INK-60)
  async function handleAddDomain(e: React.FormEvent) {
    e.preventDefault();
    if (!checkAdminOrWarn()) return;
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/domains`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ domain: newDomain }),
      });
      const data = await res.json();
      if (res.ok) {
        setDomains([data, ...domains]);
        setNewDomain('');
        setMessage('Domain added. Please add the DNS TXT record to verify.');
      } else {
        setError(data?.error?.message ?? 'Failed to add domain.');
      }
    } catch {
      setError('Failed to add domain.');
    }
  }

  // Switch Org (INK-59)
  async function handleSwitchOrg(targetOrgId: string) {
    try {
      const token = localStorage.getItem('graphsign_session_token') ?? '';
      const apiUrl = getApiUrl();
      const res = await fetch(`${apiUrl}/api/v1/organisations/switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ targetOrganisationId: targetOrgId }),
      });
      const data = await res.json();
      if (res.ok) {
        localStorage.setItem('graphsign_session_token', data.token);
        setMessage(data.message);
        setTimeout(() => window.location.reload(), 1000);
      }
    } catch {
      setError('Failed to switch organisation.');
    }
  }

  const formatBytes = (bytesStr?: string) => {
    if (!bytesStr) return '0 B';
    const bytes = Number(bytesStr);
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  };

  return (
    <div
      className="min-h-screen bg-neutral-50 flex flex-col font-sans text-neutral-900"
      data-testid="organisation-settings-container"
    >
      <HeaderNav />

      {/* Main Content Area */}
      <main className="flex-1 py-8 px-4 sm:px-6 lg:px-8 max-w-5xl mx-auto w-full space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-neutral-900 tracking-tight">
            Organisation Management
          </h1>
          <p className="text-sm text-neutral-600 mt-1">
            Manage workspace settings, teams, roles, domains, quotas, branding, and audit logs.
          </p>
        </div>

        {/* Global Banners */}
        {message && (
          <div
            className="flex items-center justify-between rounded-xl border border-green-200 bg-green-50 p-4 text-sm text-green-800 shadow-xs"
            role="status"
            data-testid="success-message"
          >
            <span>{message}</span>
            <button
              type="button"
              onClick={() => setMessage('')}
              className="text-green-600 hover:text-green-800 font-bold ml-4 p-1 text-sm leading-none"
              aria-label="Dismiss message"
            >
              ✕
            </button>
          </div>
        )}

        {error && (
          <div
            className="flex items-center justify-between rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 shadow-xs"
            role="alert"
            data-testid="error-message"
          >
            <span>{error}</span>
            <button
              type="button"
              onClick={() => setError('')}
              className="text-red-600 hover:text-red-800 font-bold ml-4 p-1 text-sm leading-none"
              aria-label="Dismiss error"
            >
              ✕
            </button>
          </div>
        )}

        {/* Tab Navigation */}
        <div className="border-b border-neutral-200 flex gap-2 sm:gap-6 overflow-x-auto">
          {[
            { id: 'general', label: 'General' },
            { id: 'branding', label: 'Branding' },
            { id: 'notifications', label: 'Notifications' },
            { id: 'members', label: 'Members' },
            { id: 'teams', label: 'Teams' },
            { id: 'roles', label: 'Custom Roles' },
            { id: 'audit', label: 'Audit Logs' },
            { id: 'usage', label: 'Usage & Quotas' },
            { id: 'compliance', label: 'Compliance' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => handleTabSwitch(tab.id as typeof activeTab)}
              className={`pb-3 text-xs font-bold border-b-2 whitespace-nowrap uppercase tracking-wider transition-colors ${
                activeTab === tab.id
                  ? 'border-[#ba0000] text-[#ba0000]'
                  : 'border-transparent text-neutral-500 hover:text-neutral-800'
              }`}
              data-testid={`tab-${tab.id}`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Tab Contents */}
        {isLoading ? (
          <div className="py-12 text-center text-neutral-500 text-sm animate-pulse">
            Loading organisation details...
          </div>
        ) : (
          <div className="rounded-2xl border border-neutral-200 bg-white p-6 sm:p-8 shadow-sm">
            {!isAdmin && (
              <div
                className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                data-testid="member-readonly-banner"
              >
                <div className="flex items-center gap-2">
                  <span className="text-amber-600 font-bold text-base">ℹ️</span>
                  <span className="font-medium text-xs sm:text-sm">
                    Only an organisation admin can change this setting. Please contact your
                    workspace administrator.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowContactAdminModal(true)}
                  className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-amber-200 text-amber-900 hover:bg-amber-300 transition-colors whitespace-nowrap self-start sm:self-auto"
                  data-testid="contact-admin-btn"
                >
                  Contact Administrator
                </button>
              </div>
            )}

            {/* GENERAL TAB */}
            {activeTab === 'general' && (
              <form onSubmit={handleSaveGeneral} className="space-y-6" data-testid="general-form">
                {/* Plan Badge Card */}
                <div className="p-4 rounded-xl border border-neutral-200 bg-neutral-50 flex items-center justify-between">
                  <div className="space-y-0.5">
                    <span className="text-xs font-semibold text-neutral-500 uppercase tracking-wider">
                      Current Workspace Plan
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-base font-bold text-neutral-900">
                        {org?.planType === 'teams' ? 'Teams Plan' : 'Individual Workspace'}
                      </span>
                      {org?.planType === 'teams' ? (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-red-50 text-[#ba0000] border border-[#ba0000]/20">
                          🏢 Multi-user Active
                        </span>
                      ) : (
                        <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-neutral-200 text-neutral-700">
                          👤 Solo Workspace
                        </span>
                      )}
                    </div>
                  </div>
                  {org?.planType === 'individual' && (
                    <button
                      type="button"
                      onClick={() => handleUpgradeToTeams()}
                      disabled={isUpgrading}
                      className="px-4 py-2 bg-[#ba0000] text-white text-xs font-bold rounded-lg shadow-sm hover:bg-[#a00000] disabled:opacity-60 transition-colors"
                      data-testid="upgrade-general-button"
                    >
                      {isUpgrading ? 'Upgrading...' : '✨ Upgrade to Teams'}
                    </button>
                  )}
                </div>

                <div>
                  <label htmlFor="orgName" className="block text-xs font-semibold text-neutral-700">
                    Workspace Name
                  </label>
                  <input
                    id="orgName"
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm shadow-sm focus:border-[#ba0000]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="sessionTimeout"
                    className="block text-xs font-semibold text-neutral-700"
                  >
                    Session Timeout (Minutes)
                  </label>
                  <input
                    id="sessionTimeout"
                    type="number"
                    min={5}
                    max={1440}
                    value={sessionTimeout}
                    onChange={(e) => setSessionTimeout(Number(e.target.value))}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm shadow-sm focus:border-[#ba0000]"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <input
                    id="mfaRequired"
                    type="checkbox"
                    checked={mfaRequired}
                    onChange={(e) => setMfaRequired(e.target.checked)}
                    className="rounded border-neutral-300 text-[#ba0000]"
                  />
                  <label htmlFor="mfaRequired" className="text-xs font-semibold text-neutral-700">
                    Require MFA for all organisation members
                  </label>
                </div>

                <div className="pt-4 border-t flex justify-between items-center">
                  <button
                    type="button"
                    onClick={handleDeleteOrg}
                    className="px-4 py-2 text-xs font-bold text-red-600 border border-red-200 rounded-lg hover:bg-red-50"
                  >
                    Delete Organisation (30-day Soft Delete)
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="rounded-lg bg-[#ba0000] px-5 py-2.5 text-xs font-bold text-white hover:bg-[#a00000]"
                  >
                    Save Changes
                  </button>
                </div>
              </form>
            )}

            {/* BRANDING TAB (INK-57) */}
            {activeTab === 'branding' && (
              <form onSubmit={handleSaveBranding} className="space-y-6" data-testid="branding-form">
                <div>
                  <label htmlFor="logoUrl" className="block text-xs font-semibold text-neutral-700">
                    Logo Image URL
                  </label>
                  <input
                    id="logoUrl"
                    type="url"
                    value={logoUrl}
                    onChange={(e) => setLogoUrl(e.target.value)}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm"
                    placeholder="https://acme.com/logo.png"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="primaryColor"
                      className="block text-xs font-semibold text-neutral-700"
                    >
                      Primary Accent Color
                    </label>
                    <div className="flex items-center gap-2 mt-1">
                      <input
                        id="primaryColor"
                        type="color"
                        value={primaryColor}
                        onChange={(e) => {
                          setPrimaryColor(e.target.value);
                          applyBrandingCssVariables({
                            primaryColor: e.target.value,
                            secondaryColor,
                          });
                        }}
                        className="h-10 w-16 rounded-lg border cursor-pointer p-1"
                      />
                      <input
                        type="text"
                        value={primaryColor}
                        onChange={(e) => {
                          setPrimaryColor(e.target.value);
                          if (/^#[0-9a-f]{6}$/i.test(e.target.value)) {
                            applyBrandingCssVariables({
                              primaryColor: e.target.value,
                              secondaryColor,
                            });
                          }
                        }}
                        className="block w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm font-mono uppercase"
                        maxLength={7}
                      />
                    </div>
                  </div>
                  <div>
                    <label
                      htmlFor="secondaryColor"
                      className="block text-xs font-semibold text-neutral-700"
                    >
                      Secondary Color
                    </label>
                    <div className="flex items-center gap-2 mt-1">
                      <input
                        id="secondaryColor"
                        type="color"
                        value={secondaryColor}
                        onChange={(e) => {
                          setSecondaryColor(e.target.value);
                          applyBrandingCssVariables({
                            primaryColor,
                            secondaryColor: e.target.value,
                          });
                        }}
                        className="h-10 w-16 rounded-lg border cursor-pointer p-1"
                      />
                      <input
                        type="text"
                        value={secondaryColor}
                        onChange={(e) => {
                          setSecondaryColor(e.target.value);
                          if (/^#[0-9a-f]{6}$/i.test(e.target.value)) {
                            applyBrandingCssVariables({
                              primaryColor,
                              secondaryColor: e.target.value,
                            });
                          }
                        }}
                        className="block w-full rounded-lg border border-neutral-300 px-3 py-2 text-sm font-mono uppercase"
                        maxLength={7}
                      />
                    </div>
                  </div>
                </div>

                {/* Live Theme & Interface Preview */}
                <div className="p-5 rounded-2xl border border-slate-200 bg-slate-50/60 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                      Live Interface Preview
                    </span>
                    <span className="text-[11px] text-slate-400">
                      Instantly updates your active application instance
                    </span>
                  </div>

                  <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-xs flex flex-wrap items-center justify-between gap-4">
                    <div className="flex items-center gap-3">
                      {logoUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={logoUrl}
                          alt="Brand Logo"
                          className="h-8 max-h-8 max-w-[140px] object-contain rounded"
                          onError={(e) => {
                            (e.currentTarget as HTMLElement).style.display = 'none';
                          }}
                        />
                      ) : (
                        <div
                          className="h-8 w-8 rounded-lg text-white font-black text-lg flex items-center justify-center shadow-xs"
                          style={{ backgroundColor: primaryColor }}
                        >
                          g
                        </div>
                      )}
                      <div>
                        <div className="text-sm font-bold text-slate-900">
                          {org?.name || name || 'Your Organisation'}
                        </div>
                        <div className="text-xs text-slate-500">
                          Sender: {defaultSenderName || 'Document Coordinator'}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="py-2 px-4 rounded-xl text-white font-semibold text-xs shadow-xs transition-opacity hover:opacity-90"
                        style={{ backgroundColor: primaryColor }}
                      >
                        Sign Document
                      </button>
                      <span
                        className="py-1 px-2.5 rounded-lg text-xs font-bold"
                        style={{
                          backgroundColor: `${primaryColor}18`,
                          color: primaryColor,
                        }}
                      >
                        Verified Seal
                      </span>
                    </div>
                  </div>
                </div>

                <div>
                  <label
                    htmlFor="senderName"
                    className="block text-xs font-semibold text-neutral-700"
                  >
                    Default Email Sender Name
                  </label>
                  <input
                    id="senderName"
                    type="text"
                    value={defaultSenderName}
                    onChange={(e) => setDefaultSenderName(e.target.value)}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="companyAddress"
                    className="block text-xs font-semibold text-neutral-700"
                  >
                    Company Address
                  </label>
                  <input
                    id="companyAddress"
                    type="text"
                    value={companyAddress}
                    onChange={(e) => setCompanyAddress(e.target.value)}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm"
                  />
                </div>

                <div>
                  <label
                    htmlFor="emailFooter"
                    className="block text-xs font-semibold text-neutral-700"
                  >
                    Email Footer Text
                  </label>
                  <textarea
                    id="emailFooter"
                    rows={2}
                    value={emailFooterText}
                    onChange={(e) => setEmailFooterText(e.target.value)}
                    className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-sm"
                  />
                </div>

                <button
                  type="submit"
                  disabled={isSaving}
                  className="rounded-lg bg-brand-600 px-5 py-2.5 text-xs font-bold text-white hover:bg-brand-700 transition-colors shadow-xs"
                >
                  {isSaving ? 'Saving...' : 'Save Branding'}
                </button>
              </form>
            )}

            {/* NOTIFICATIONS TAB (INK-114) */}
            {activeTab === 'notifications' && (
              <form
                onSubmit={handleSaveNotifications}
                className="space-y-6"
                data-testid="notifications-section"
              >
                <div>
                  <h3 className="text-sm font-bold text-neutral-900">
                    Automated Notification Triggers & Policies
                  </h3>
                  <p className="text-xs text-neutral-500 mt-1">
                    Configure automated lifecycle notifications, signature reminder intervals,
                    expiration alerts, and default email footer notices across your organisation.
                  </p>
                </div>

                <div className="rounded-xl border border-neutral-200 bg-white p-5 space-y-5 shadow-xs">
                  {/* Automated Reminders Switch */}
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900">Automated Reminders</h4>
                      <p className="text-xs text-neutral-500">
                        Automatically dispatch reminder emails to pending signers based on your
                        schedule.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={notificationSettings.sendReminders}
                        onChange={(e) =>
                          setNotificationSettings((prev) => ({
                            ...prev,
                            sendReminders: e.target.checked,
                          }))
                        }
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-neutral-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-neutral-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#ba0000]"></div>
                    </label>
                  </div>

                  {/* Reminder Frequency */}
                  {notificationSettings.sendReminders && (
                    <div className="pt-2 border-t border-neutral-100 flex items-center justify-between gap-4">
                      <div>
                        <label
                          htmlFor="reminderFrequency"
                          className="block text-xs font-semibold text-neutral-700"
                        >
                          Reminder Frequency
                        </label>
                        <p className="text-xs text-neutral-400">
                          Number of days between automated reminder notices.
                        </p>
                      </div>
                      <select
                        id="reminderFrequency"
                        value={notificationSettings.reminderFrequencyDays}
                        onChange={(e) =>
                          setNotificationSettings((prev) => ({
                            ...prev,
                            reminderFrequencyDays: Number(e.target.value),
                          }))
                        }
                        className="rounded-lg border border-neutral-300 px-3.5 py-2 text-xs font-medium bg-white text-neutral-800 focus:outline-none focus:border-[#ba0000]"
                      >
                        <option value={1}>Every 1 Day (Daily)</option>
                        <option value={2}>Every 2 Days</option>
                        <option value={3}>Every 3 Days (Recommended)</option>
                        <option value={5}>Every 5 Days</option>
                        <option value={7}>Every 7 Days (Weekly)</option>
                        <option value={14}>Every 14 Days (Bi-weekly)</option>
                      </select>
                    </div>
                  )}

                  {/* Expiration Warnings Switch */}
                  <div className="pt-2 border-t border-neutral-100 flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900">
                        24-Hour Expiration Warnings
                      </h4>
                      <p className="text-xs text-neutral-500">
                        Alert pending signers and authors 24 hours prior to document expiration.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={notificationSettings.sendExpiryWarnings}
                        onChange={(e) =>
                          setNotificationSettings((prev) => ({
                            ...prev,
                            sendExpiryWarnings: e.target.checked,
                          }))
                        }
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-neutral-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-neutral-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#ba0000]"></div>
                    </label>
                  </div>

                  {/* Completion Copy Switch */}
                  <div className="pt-2 border-t border-neutral-100 flex items-center justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900">Completion Notices</h4>
                      <p className="text-xs text-neutral-500">
                        Send a final executed completion copy & download link to all signing
                        participants.
                      </p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={notificationSettings.sendCompletionEmails}
                        onChange={(e) =>
                          setNotificationSettings((prev) => ({
                            ...prev,
                            sendCompletionEmails: e.target.checked,
                          }))
                        }
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-neutral-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-neutral-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-[#ba0000]"></div>
                    </label>
                  </div>

                  {/* Custom Notification Footer Text */}
                  <div className="pt-2 border-t border-neutral-100">
                    <label
                      htmlFor="customFooterText"
                      className="block text-xs font-semibold text-neutral-700"
                    >
                      Custom Notification Email Footer
                    </label>
                    <p className="text-xs text-neutral-400 mb-2">
                      Appended to all automated invitation, reminder, and completion emails
                      dispatched by this organisation.
                    </p>
                    <textarea
                      id="customFooterText"
                      rows={3}
                      value={notificationSettings.customFooterText}
                      onChange={(e) =>
                        setNotificationSettings((prev) => ({
                          ...prev,
                          customFooterText: e.target.value,
                        }))
                      }
                      placeholder="e.g., Confidential document dispatched by Acme Legal Department. For support, contact legal@acme.com."
                      className="mt-1 block w-full rounded-lg border border-neutral-300 px-3.5 py-2 text-xs text-neutral-900 focus:outline-none focus:border-[#ba0000]"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={isSavingNotifications}
                  className="rounded-lg bg-[#ba0000] px-5 py-2.5 text-xs font-bold text-white hover:bg-[#a00000] disabled:opacity-50 transition"
                >
                  {isSavingNotifications ? 'Saving...' : 'Save Notification Preferences'}
                </button>
              </form>
            )}

            {/* MEMBERS TAB (INK-56 & FR-014) */}
            {activeTab === 'members' && (
              <div className="space-y-6" data-testid="members-section">
                {/* ACTIVE MEMBERS TABLE */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900 uppercase">
                        Active Workspace Members ({members.length})
                      </h4>
                      <p className="text-xs text-neutral-500">
                        Manage existing workspace team members, their roles, and access status.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={fetchMembers}
                      disabled={isLoadingMembers}
                      className="text-xs font-semibold text-neutral-600 hover:text-neutral-900 bg-neutral-100 hover:bg-neutral-200 px-3 py-1.5 rounded-lg border border-neutral-200 transition-colors disabled:opacity-50"
                      data-testid="refresh-members-button"
                    >
                      {isLoadingMembers ? 'Refreshing...' : '🔄 Refresh'}
                    </button>
                  </div>

                  <div className="divide-y border rounded-xl overflow-hidden bg-white shadow-xs">
                    {isLoadingMembers && members.length === 0 ? (
                      <div className="p-8 text-center text-xs text-neutral-400 animate-pulse">
                        Loading workspace members...
                      </div>
                    ) : members.length > 0 ? (
                      members.map((m) => (
                        <div
                          key={m.id}
                          className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-neutral-50/50"
                          data-testid={`member-row-${m.id}`}
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-sm text-neutral-900">
                                {m.name || m.email}
                              </span>
                              {m.isPrimary && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 uppercase">
                                  Primary Org
                                </span>
                              )}
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded uppercase ${
                                  m.status === 'suspended'
                                    ? 'bg-red-100 text-red-800'
                                    : 'bg-green-100 text-green-800'
                                }`}
                              >
                                {m.status}
                              </span>
                            </div>
                            <p className="text-xs text-neutral-500 mt-0.5">{m.email}</p>
                            <p className="text-[11px] text-neutral-400 mt-0.5">
                              Role:{' '}
                              <span className="font-semibold text-neutral-700 font-mono">
                                {m.role}
                              </span>
                              {m.joinedAt && ` • Joined ${formatDateTime(m.joinedAt)}`}
                            </p>
                          </div>

                          <div className="flex items-center gap-2">
                            {isAdmin && m.role !== 'org_admin' && m.role !== 'super_admin' && (
                              <button
                                type="button"
                                onClick={() => initiatePromoteToAdmin(m.id)}
                                className="px-2.5 py-1 text-xs font-semibold text-purple-700 bg-purple-50 hover:bg-purple-100 rounded border border-purple-200 transition-colors"
                                data-testid={`promote-admin-${m.id}`}
                              >
                                Promote to Admin 👑
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => handleToggleMemberStatus(m.id, m.status)}
                              className="px-2.5 py-1 text-xs font-semibold text-neutral-700 bg-neutral-100 hover:bg-neutral-200 rounded border border-neutral-300 transition-colors"
                              data-testid={`toggle-status-${m.id}`}
                            >
                              {m.status === 'suspended' ? 'Activate' : 'Suspend'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRemoveMember(m.id, m.email)}
                              className="px-2.5 py-1 text-xs font-semibold text-red-600 bg-red-50 hover:bg-red-100 rounded border border-red-200 transition-colors"
                              data-testid={`remove-member-${m.id}`}
                            >
                              Remove
                            </button>
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="p-8 text-center text-xs text-neutral-400">
                        No active workspace members found.
                      </div>
                    )}
                  </div>
                </div>

                <form
                  onSubmit={handleInviteMember}
                  className="rounded-xl border p-4 bg-neutral-50 space-y-3"
                >
                  <h4 className="text-xs font-bold text-neutral-900 uppercase">
                    Invite Workspace Member
                  </h4>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <input
                      type="email"
                      required
                      placeholder="user@example.com"
                      value={inviteEmail}
                      onChange={(e) => setInviteEmail(e.target.value)}
                      className="rounded-lg border px-3 py-1.5 text-xs bg-white col-span-2"
                    />
                    <select
                      value={inviteRole}
                      onChange={(e) => setInviteRole(e.target.value)}
                      className="rounded-lg border px-3 py-1.5 text-xs bg-white"
                      data-testid="role-select-dropdown"
                    >
                      <option value="user">User</option>
                      <option value="sender">Sender / Author</option>
                      <option value="reviewer">Reviewer</option>
                      <option value="approver">Approver</option>
                      <option value="signer">Signer</option>
                      <option value="auditor">Auditor</option>
                      <option value="org_admin">Organisation Admin</option>
                      <option value="super_admin">Super Admin (Platform Restricted)</option>
                    </select>
                  </div>
                  <button
                    type="submit"
                    className="px-3 py-1.5 bg-[#ba0000] text-white text-xs font-bold rounded-lg"
                  >
                    Send Email Invitation
                  </button>
                </form>

                <div className="divide-y border rounded-xl">
                  {invitations.length > 0 ? (
                    invitations.map((inv) => (
                      <div key={inv.id} className="p-4 flex justify-between items-center">
                        <div>
                          <span className="font-bold text-sm text-neutral-900">{inv.email}</span>
                          <p className="text-xs text-neutral-500">Role: {inv.role}</p>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="text-xs font-bold uppercase px-2 py-0.5 rounded bg-amber-100 text-amber-800">
                            {inv.status}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleResendInvitation(inv.id)}
                            className="px-2.5 py-1 text-xs font-semibold text-neutral-700 bg-neutral-100 hover:bg-neutral-200 rounded border border-neutral-300 transition-colors"
                            data-testid="reinvite-button"
                          >
                            Reinvite ✉️
                          </button>
                        </div>
                      </div>
                    ))
                  ) : (
                    <div className="p-8 text-center text-xs text-neutral-400">
                      No invitations sent yet. Use the form above to invite team members.
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* TEAMS TAB (INK-52 & INK-53) */}
            {activeTab === 'teams' && (
              <div className="space-y-6" data-testid="teams-section">
                <form
                  onSubmit={handleCreateTeam}
                  className="rounded-xl border p-4 bg-neutral-50 space-y-3"
                >
                  <h4 className="text-xs font-bold text-neutral-900 uppercase">Create New Team</h4>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <input
                      type="text"
                      required
                      placeholder="Team Name (e.g. Finance)"
                      value={teamName}
                      onChange={(e) => setTeamName(e.target.value)}
                      className="rounded-lg border px-3 py-1.5 text-xs bg-white"
                    />
                    <input
                      type="text"
                      placeholder="Description"
                      value={teamDesc}
                      onChange={(e) => setTeamDesc(e.target.value)}
                      className="rounded-lg border px-3 py-1.5 text-xs bg-white"
                    />
                  </div>
                  <button
                    type="submit"
                    className="px-3 py-1.5 bg-[#ba0000] text-white text-xs font-bold rounded-lg"
                  >
                    + Create Team
                  </button>
                </form>

                <div className="divide-y border rounded-xl overflow-hidden bg-white">
                  {teams.length > 0 ? (
                    teams.map((team) => {
                      const isExpanded = expandedTeamId === team.id;
                      const isAdding = addingMemberTeamId === team.id;
                      const teamMemberUserIds = new Set(team.members?.map((m) => m.user.id) || []);
                      const availableMembers = members.filter((m) => !teamMemberUserIds.has(m.id));

                      return (
                        <div key={team.id} className="p-4 space-y-3">
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="font-bold text-sm text-neutral-900">
                                  {team.name}
                                </span>
                                {team.lead && (
                                  <span className="text-[11px] font-medium text-neutral-500 bg-neutral-100 px-2 py-0.5 rounded">
                                    Lead: {team.lead.name || team.lead.email}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-neutral-500 mt-0.5">
                                {team.description || 'No description provided'}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 self-start sm:self-auto">
                              <span className="text-xs font-semibold text-neutral-700 bg-neutral-100 px-2.5 py-1 rounded-full">
                                {team.members?.length || 0} Members
                              </span>
                              <button
                                type="button"
                                onClick={() => setExpandedTeamId(isExpanded ? null : team.id)}
                                className="px-3 py-1 text-xs font-semibold text-neutral-700 bg-neutral-100 hover:bg-neutral-200 rounded transition-colors"
                              >
                                {isExpanded ? 'Hide Members ▴' : 'View Members ▾'}
                              </button>
                              {isAdmin && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAddingMemberTeamId(isAdding ? null : team.id);
                                    if (!isExpanded) setExpandedTeamId(team.id);
                                  }}
                                  className="px-3 py-1 text-xs font-bold text-white bg-[#ba0000] hover:bg-[#a00000] rounded shadow-xs transition-colors"
                                >
                                  + Add Member
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Member management panel */}
                          {isExpanded && (
                            <div className="mt-3 pt-3 border-t space-y-3 bg-neutral-50 -mx-4 -mb-4 p-4">
                              {isAdding && (
                                <div className="p-3 bg-white border rounded-lg flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                                  <select
                                    value={selectedMemberToAdd}
                                    onChange={(e) => setSelectedMemberToAdd(e.target.value)}
                                    className="flex-1 rounded border px-3 py-1.5 text-xs bg-white text-neutral-900"
                                  >
                                    <option value="">
                                      Select an organisation member to add...
                                    </option>
                                    {availableMembers.map((m) => (
                                      <option key={m.id} value={m.id}>
                                        {m.name ? `${m.name} (${m.email})` : m.email}
                                      </option>
                                    ))}
                                  </select>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      disabled={!selectedMemberToAdd || isManagingTeamMember}
                                      onClick={() =>
                                        handleAddTeamMember(team.id, selectedMemberToAdd)
                                      }
                                      className="px-3 py-1.5 bg-[#ba0000] text-white text-xs font-bold rounded hover:bg-[#a00000] disabled:opacity-50 transition-colors"
                                    >
                                      {isManagingTeamMember ? 'Adding...' : 'Confirm'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setAddingMemberTeamId(null);
                                        setSelectedMemberToAdd('');
                                      }}
                                      className="px-3 py-1.5 border border-neutral-300 text-neutral-600 text-xs font-semibold rounded hover:bg-neutral-100 transition-colors"
                                    >
                                      Cancel
                                    </button>
                                  </div>
                                </div>
                              )}

                              <div className="space-y-1.5">
                                <h5 className="text-[11px] font-bold text-neutral-500 uppercase tracking-wider">
                                  Team Members ({team.members?.length || 0})
                                </h5>
                                {team.members && team.members.length > 0 ? (
                                  <div className="divide-y bg-white border rounded-lg">
                                    {team.members.map((m) => (
                                      <div
                                        key={m.user.id}
                                        className="p-2.5 px-3 flex items-center justify-between text-xs"
                                      >
                                        <div>
                                          <span className="font-semibold text-neutral-900">
                                            {m.user.name || m.user.email}
                                          </span>
                                          {m.user.name && (
                                            <span className="text-neutral-500 ml-1.5 text-[11px]">
                                              {m.user.email}
                                            </span>
                                          )}
                                        </div>
                                        {isAdmin && (
                                          <button
                                            type="button"
                                            disabled={isManagingTeamMember}
                                            onClick={() =>
                                              handleRemoveTeamMember(team.id, m.user.id)
                                            }
                                            className="px-2 py-0.5 text-[11px] font-semibold text-red-600 hover:text-red-800 hover:bg-red-50 rounded transition-colors disabled:opacity-50"
                                          >
                                            Remove
                                          </button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="text-xs text-neutral-400 italic py-2">
                                    No members in this team yet. Click &quot;+ Add Member&quot; to
                                    assign users.
                                  </p>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  ) : (
                    <div className="p-8 text-center text-xs text-neutral-400">
                      No teams created yet. Create your first team using the form above.
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* CUSTOM ROLES TAB (INK-54 & INK-55) */}
            {activeTab === 'roles' && (
              <div className="space-y-8" data-testid="roles-section">
                {/* Individual Plan Upgrade Banner if on Individual */}
                {org?.planType === 'individual' && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/80 p-5 space-y-3">
                    <div className="flex items-start justify-between">
                      <div>
                        <span className="text-xs font-bold uppercase tracking-wider text-amber-800 bg-amber-100 px-2 py-0.5 rounded">
                          Teams Feature
                        </span>
                        <h4 className="text-sm font-bold text-neutral-900 mt-1.5">
                          Role Management is available on the Teams Plan
                        </h4>
                        <p className="text-xs text-neutral-600 mt-0.5">
                          Upgrade your workspace to assign roles, delegate admin privileges, and
                          create custom permission matrices.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleUpgradeToTeams()}
                        disabled={isUpgrading}
                        className="px-4 py-2 bg-[#ba0000] text-white text-xs font-bold rounded-lg shadow-sm hover:bg-[#a00000] disabled:opacity-60 transition-colors shrink-0"
                        data-testid="upgrade-roles-button"
                      >
                        {isUpgrading ? 'Upgrading...' : '✨ Upgrade to Teams'}
                      </button>
                    </div>
                  </div>
                )}

                {/* System Default Roles Overview */}
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-neutral-900">Default System Roles</h3>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Overview of built-in roles and their capabilities across the workspace.
                      </p>
                    </div>
                    <span className="text-xs text-neutral-500 font-medium bg-neutral-100 px-2.5 py-1 rounded-full">
                      7 Standard Roles
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>👑</span> Organisation Admin
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-red-100 text-red-800">
                          org_admin
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Full workspace administration, member invitations, compliance settings,
                        session timeout, audit logs, and role delegation (can assign other admins).
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>✉️</span> Sender / Author
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-blue-100 text-blue-800">
                          sender
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Can draft, create, upload, activate, and dispatch agreements for electronic
                        signature. Can also create and manage workspace templates.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>✅</span> Workflow Approver
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-green-100 text-green-800">
                          approver
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Authorized to review and formally approve or reject agreements during
                        multi-stage approval workflows prior to external dispatch.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>🔍</span> Document Reviewer
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-purple-100 text-purple-800">
                          reviewer
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Can inspect draft agreements and submit feedback notes, comments, or
                        modification requests before signing.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>✍️</span> Document Signer
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-teal-100 text-teal-800">
                          signer
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Dedicated participant role with access to view and execute signature,
                        initial, and date fields assigned to their account.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>📊</span> Compliance Auditor
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-amber-100 text-amber-800">
                          auditor
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Read-only access to view immutable audit trails, completion certificates,
                        and verify ESIGN/eIDAS compliance.
                      </p>
                    </div>

                    <div className="p-3.5 rounded-xl border border-neutral-200 bg-neutral-50/50 space-y-1 md:col-span-2">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-900 flex items-center gap-1.5">
                          <span>👤</span> Standard User
                        </span>
                        <span className="text-[10px] font-mono font-semibold px-2 py-0.5 rounded bg-neutral-200 text-neutral-800">
                          user
                        </span>
                      </div>
                      <p className="text-xs text-neutral-600">
                        Base team member role with self-service agreement management and personal
                        workspace access.
                      </p>
                    </div>
                  </div>

                  <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl text-xs text-blue-900 flex items-center gap-2">
                    <span className="text-base shrink-0">💡</span>
                    <span>
                      <strong>Admin Delegation:</strong> Organisation Admins have full permissions
                      to assign the <code>Organisation Admin</code> (<code>org_admin</code>) role to
                      add more admins to the workspace.
                    </span>
                  </div>
                </div>

                {/* Custom Role Creation Section */}
                <div className="space-y-4 pt-4 border-t border-neutral-200">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-neutral-900">Custom Role Builder</h3>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Define custom roles with granular access controls for specialized team
                        workflows.
                      </p>
                    </div>
                  </div>

                  <form
                    onSubmit={handleCreateCustomRole}
                    className="rounded-xl border p-4 bg-neutral-50 space-y-4"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-xs font-semibold text-neutral-700 mb-1">
                          Role Name
                        </label>
                        <input
                          type="text"
                          required
                          placeholder="e.g. Legal Counsel"
                          value={roleName}
                          onChange={(e) => setRoleName(e.target.value)}
                          className="w-full rounded-lg border px-3 py-1.5 text-xs bg-white"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-semibold text-neutral-700 mb-1">
                          Description
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Can review and archive agreements"
                          value={roleDesc}
                          onChange={(e) => setRoleDesc(e.target.value)}
                          className="w-full rounded-lg border px-3 py-1.5 text-xs bg-white"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-neutral-700 mb-2">
                        Granted Permissions Matrix
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 text-xs">
                        {[
                          'document:read',
                          'document:write',
                          'document:send',
                          'document:sign',
                          'document:archive',
                          'document:delete',
                          'template:read',
                          'template:write',
                          'template:publish',
                          'template:archive',
                          'organisation:read',
                          'organisation:manage',
                          'roles:manage',
                        ].map((perm) => (
                          <label
                            key={perm}
                            className={`flex items-center gap-2 p-2 rounded-lg border text-xs cursor-pointer transition-colors ${
                              selectedPerms.includes(perm)
                                ? 'bg-red-50/70 border-[#ba0000]/40 text-[#ba0000] font-semibold'
                                : 'bg-white border-neutral-200 text-neutral-700 hover:border-neutral-300'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={selectedPerms.includes(perm)}
                              onChange={(e) =>
                                e.target.checked
                                  ? setSelectedPerms([...selectedPerms, perm])
                                  : setSelectedPerms(selectedPerms.filter((p) => p !== perm))
                              }
                              className="rounded text-[#ba0000] focus:ring-[#ba0000]"
                            />
                            <span className="truncate">{perm}</span>
                          </label>
                        ))}
                      </div>
                    </div>

                    <button
                      type="submit"
                      className="px-4 py-2 bg-[#ba0000] text-white text-xs font-bold rounded-lg shadow-sm hover:bg-[#a00000] transition-colors"
                      data-testid="create-custom-role-button"
                    >
                      + Create Custom Role
                    </button>
                  </form>

                  <div className="divide-y border rounded-xl">
                    {roles.length > 0 ? (
                      roles.map((r) => (
                        <div key={r.id} className="p-4 flex justify-between items-center">
                          <div>
                            <span className="font-bold text-sm text-neutral-900">{r.name}</span>
                            <p className="text-xs text-neutral-500">
                              {r.description || 'Custom defined role'}
                            </p>
                          </div>
                          <div className="flex flex-wrap gap-1 max-w-xs justify-end">
                            {r.permissions?.map((p) => (
                              <span
                                key={p}
                                className="text-[10px] font-mono bg-neutral-100 px-1.5 py-0.5 rounded text-neutral-700 border border-neutral-200"
                              >
                                {p}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))
                    ) : (
                      <div className="p-8 text-center text-xs text-neutral-400">
                        No custom roles defined yet. Use the builder above to configure tailored
                        roles.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* DOMAINS TAB (INK-60) */}
            {activeTab === 'domains' && (
              <div className="space-y-6" data-testid="domains-section">
                <form
                  onSubmit={handleAddDomain}
                  className="rounded-xl border p-4 bg-neutral-50 space-y-3"
                >
                  <h4 className="text-xs font-bold text-neutral-900 uppercase">
                    Add Custom Domain
                  </h4>
                  <div className="flex gap-3">
                    <input
                      type="text"
                      required
                      placeholder="mycompany.graphomy.com"
                      value={newDomain}
                      onChange={(e) => setNewDomain(e.target.value)}
                      className="flex-1 rounded-lg border px-3 py-1.5 text-xs bg-white"
                    />
                    <button
                      type="submit"
                      className="px-4 py-1.5 bg-[#ba0000] text-white text-xs font-bold rounded-lg"
                    >
                      Add Domain
                    </button>
                  </div>
                </form>

                <div className="divide-y border rounded-xl">
                  {domains.length > 0 ? (
                    domains.map((d) => (
                      <div key={d.id} className="p-4 space-y-2">
                        <div className="flex justify-between items-center">
                          <div>
                            <span className="font-bold text-sm text-neutral-900">{d.domain}</span>
                            {d.verifiedAt && (
                              <p className="text-[11px] text-green-700 mt-0.5">
                                Verified on {formatDateTime(d.verifiedAt)}
                              </p>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-xs font-bold uppercase px-2 py-0.5 rounded ${
                                d.status === 'verified'
                                  ? 'bg-green-100 text-green-800'
                                  : 'bg-amber-100 text-amber-800'
                              }`}
                            >
                              {d.status}
                            </span>
                            {d.status !== 'verified' && (
                              <button
                                type="button"
                                disabled={verifyingDomainId === d.id}
                                onClick={() => handleVerifyDomain(d.id)}
                                className="px-2.5 py-1 text-xs font-semibold text-white bg-[#ba0000] hover:bg-[#a00000] rounded shadow-xs transition-colors disabled:opacity-50"
                                data-testid={`verify-domain-${d.id}`}
                              >
                                {verifyingDomainId === d.id ? 'Verifying...' : 'Verify DNS 🔍'}
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="text-xs font-mono text-neutral-500">
                          DNS TXT:{' '}
                          <code className="bg-neutral-100 px-1 rounded">{d.verificationToken}</code>
                        </p>
                      </div>
                    ))
                  ) : (
                    <div className="p-8 text-center text-xs text-neutral-400">
                      No custom domains added yet. Add a domain above to configure custom branding.
                    </div>
                  )}
                </div>

                {/* Onboarding Policy Configuration (INK-318) */}
                <form
                  onSubmit={handleSaveDomainPolicy}
                  className="rounded-xl border p-4 bg-neutral-50 space-y-3"
                  data-testid="domain-policy-form"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900 uppercase">
                        Domain-Based Membership & Onboarding Policy
                      </h4>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Define how newly registered users with matching email domains join this
                        organisation.
                      </p>
                    </div>
                    {isAdmin && (
                      <button
                        type="submit"
                        disabled={isSavingDomainPolicy}
                        className="px-3 py-1 bg-[#ba0000] text-white text-xs font-bold rounded-lg hover:bg-[#a00000] disabled:opacity-50 transition-colors self-start sm:self-auto"
                        data-testid="save-domain-policy-btn"
                      >
                        {isSavingDomainPolicy ? 'Saving...' : 'Save Policy'}
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
                    <label
                      className={`flex flex-col p-3 rounded-lg border cursor-pointer transition-all ${
                        domainPolicy === 'admin_approval'
                          ? 'border-[#ba0000] bg-red-50/40 text-neutral-900'
                          : 'border-neutral-200 bg-white text-neutral-600'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="domainPolicy"
                          value="admin_approval"
                          checked={domainPolicy === 'admin_approval'}
                          onChange={() => setDomainPolicy('admin_approval')}
                          disabled={!isAdmin}
                          className="text-[#ba0000] focus:ring-[#ba0000]"
                        />
                        <span className="text-xs font-bold">Admin Approval (Default)</span>
                      </div>
                      <span className="text-[11px] text-neutral-500 mt-1 pl-5">
                        New users submit a join request. An admin must approve before membership
                        activates.
                      </span>
                    </label>

                    <label
                      className={`flex flex-col p-3 rounded-lg border cursor-pointer transition-all ${
                        domainPolicy === 'automatic'
                          ? 'border-[#ba0000] bg-red-50/40 text-neutral-900'
                          : 'border-neutral-200 bg-white text-neutral-600'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="domainPolicy"
                          value="automatic"
                          checked={domainPolicy === 'automatic'}
                          onChange={() => setDomainPolicy('automatic')}
                          disabled={!isAdmin}
                          className="text-[#ba0000] focus:ring-[#ba0000]"
                        />
                        <span className="text-xs font-bold">Automatic Membership</span>
                      </div>
                      <span className="text-[11px] text-neutral-500 mt-1 pl-5">
                        Eligible users automatically join with standard Member role. Requires
                        verified DNS TXT domain.
                      </span>
                    </label>

                    <label
                      className={`flex flex-col p-3 rounded-lg border cursor-pointer transition-all ${
                        domainPolicy === 'disabled'
                          ? 'border-[#ba0000] bg-red-50/40 text-neutral-900'
                          : 'border-neutral-200 bg-white text-neutral-600'
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="domainPolicy"
                          value="disabled"
                          checked={domainPolicy === 'disabled'}
                          onChange={() => setDomainPolicy('disabled')}
                          disabled={!isAdmin}
                          className="text-[#ba0000] focus:ring-[#ba0000]"
                        />
                        <span className="text-xs font-bold">Disabled</span>
                      </div>
                      <span className="text-[11px] text-neutral-500 mt-1 pl-5">
                        Domain matching disabled. Users can only join via explicit single-use email
                        invitation.
                      </span>
                    </label>
                  </div>
                </form>

                {/* Pending Join Requests (INK-318) */}
                <div className="space-y-3" data-testid="join-requests-section">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-bold text-neutral-900 uppercase">
                        Pending Join Requests ({joinRequests.length})
                      </h4>
                      <p className="text-xs text-neutral-500 mt-0.5">
                        Users from your verified domain awaiting administrator approval.
                      </p>
                    </div>
                  </div>

                  <div className="divide-y border rounded-xl overflow-hidden bg-white">
                    {joinRequests.length > 0 ? (
                      joinRequests.map((req) => (
                        <div key={req.id} className="p-4 flex items-center justify-between">
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-bold text-xs text-neutral-900">
                                {req.user?.name || req.user?.email}
                              </span>
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 uppercase">
                                {req.status}
                              </span>
                            </div>
                            <p className="text-xs text-neutral-500 mt-0.5">{req.user?.email}</p>
                            <p className="text-[11px] text-neutral-400 mt-0.5">
                              Requested {formatDateTime(req.createdAt)}
                            </p>
                          </div>

                          {isAdmin && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => handleReviewJoinRequest(req.id, 'approve')}
                                className="px-3 py-1 text-xs font-bold text-white bg-green-600 hover:bg-green-700 rounded shadow-xs transition-colors"
                                data-testid={`approve-request-${req.id}`}
                              >
                                Approve ✓
                              </button>
                              <button
                                type="button"
                                onClick={() => handleReviewJoinRequest(req.id, 'reject')}
                                className="px-3 py-1 text-xs font-semibold text-red-600 bg-red-50 hover:bg-red-100 rounded border border-red-200 transition-colors"
                                data-testid={`reject-request-${req.id}`}
                              >
                                Reject ✕
                              </button>
                            </div>
                          )}
                        </div>
                      ))
                    ) : (
                      <div className="p-6 text-center text-xs text-neutral-400">
                        No pending join requests.
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* AUDIT LOGS TAB (INK-58) */}
            {activeTab === 'audit' && (
              <div className="space-y-4" data-testid="audit-section">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-bold uppercase text-neutral-900">
                      Organisation Audit Logs
                    </h3>
                    <span className="text-xs text-neutral-500 font-medium">
                      Showing 10 records per page • Total {auditTotal} events
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={isExportingAudit}
                      onClick={() => handleExportAudit('csv')}
                      className="px-3 py-1.5 border border-neutral-300 rounded-lg text-xs font-semibold text-neutral-700 bg-white hover:bg-neutral-50 shadow-xs transition-colors disabled:opacity-50 flex items-center gap-1.5"
                      data-testid="export-audit-csv"
                    >
                      <span>📥</span> {isExportingAudit ? 'Exporting...' : 'Export CSV'}
                    </button>
                    <button
                      type="button"
                      disabled={isExportingAudit}
                      onClick={() => handleExportAudit('json')}
                      className="px-3 py-1.5 border border-neutral-300 rounded-lg text-xs font-semibold text-neutral-700 bg-white hover:bg-neutral-50 shadow-xs transition-colors disabled:opacity-50 flex items-center gap-1.5"
                      data-testid="export-audit-json"
                    >
                      <span>📥</span> {isExportingAudit ? 'Exporting...' : 'Export JSON'}
                    </button>
                  </div>
                </div>

                <div className="overflow-x-auto border rounded-xl bg-white shadow-xs">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-neutral-50 border-b font-bold text-neutral-700">
                      <tr>
                        <th className="p-3">Timestamp</th>
                        <th className="p-3">Action</th>
                        <th className="p-3">Resource</th>
                        <th className="p-3">Actor</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {auditLogs.length > 0 ? (
                        auditLogs.map((log) => (
                          <tr key={log.id} className="hover:bg-neutral-50">
                            <td className="p-3 text-neutral-500 font-medium whitespace-nowrap">
                              {formatDateTime(log.createdAt)}
                            </td>
                            <td className="p-3 font-bold text-neutral-900">{log.action}</td>
                            <td className="p-3 text-neutral-600">{log.resourceType}</td>
                            <td className="p-3 text-neutral-600">{log.user?.email || 'System'}</td>
                          </tr>
                        ))
                      ) : (
                        <tr>
                          <td colSpan={4} className="p-6 text-center text-neutral-400">
                            {isLoadingAudit
                              ? 'Loading audit records...'
                              : 'No audit log records found.'}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>

                {/* PAGINATION CONTROLS */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2 border-t text-xs text-neutral-600">
                  <span>
                    Showing {auditLogs.length > 0 ? (auditPage - 1) * 10 + 1 : 0} to{' '}
                    {Math.min(auditPage * 10, auditTotal)} of {auditTotal} records
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={auditPage <= 1 || isLoadingAudit}
                      onClick={() => fetchAuditLogs(auditPage - 1)}
                      className="px-3 py-1.5 border rounded-lg hover:bg-neutral-100 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors"
                    >
                      ← Previous
                    </button>
                    <span className="font-semibold text-neutral-800 px-1">
                      Page {auditPage} of {Math.max(1, auditTotalPages)}
                    </span>
                    <button
                      type="button"
                      disabled={auditPage >= auditTotalPages || isLoadingAudit}
                      onClick={() => fetchAuditLogs(auditPage + 1)}
                      className="px-3 py-1.5 border rounded-lg hover:bg-neutral-100 disabled:opacity-40 disabled:cursor-not-allowed font-medium transition-colors"
                    >
                      Next →
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* USAGE TAB */}
            {activeTab === 'usage' && (
              <div className="space-y-6" data-testid="usage-section">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b pb-4">
                  <div>
                    <h3 className="text-sm font-bold text-neutral-900">Usage & Resource Quotas</h3>
                    <p className="text-xs text-neutral-500 mt-0.5">
                      Monitor consumed storage, document transaction volume, and user seat
                      allocation.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider px-2.5 py-1 rounded-full bg-neutral-100 text-neutral-800 border">
                      Plan: {org?.planType?.toUpperCase() || 'STANDARD'}
                    </span>
                  </div>
                </div>

                {usage ? (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                    {/* Storage Meter Card */}
                    <div className="border rounded-xl p-5 bg-white space-y-3 shadow-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-600 uppercase tracking-wider">
                          Cloud Storage
                        </span>
                        <span
                          className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                            usage.storageUsagePercent >= 90
                              ? 'bg-red-100 text-red-700'
                              : usage.storageUsagePercent >= 80
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-emerald-100 text-emerald-700'
                          }`}
                        >
                          {usage.storageUsagePercent}%
                        </span>
                      </div>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-xl font-extrabold text-neutral-900">
                          {formatBytes(usage.storageUsedBytes)}
                        </span>
                        <span className="text-xs font-medium text-neutral-400">
                          / {formatBytes(usage.storageQuotaBytes)}
                        </span>
                      </div>
                      <div className="w-full bg-neutral-100 rounded-full h-2 overflow-hidden">
                        <div
                          className={`h-2 transition-all duration-300 rounded-full ${
                            usage.storageUsagePercent >= 90
                              ? 'bg-red-600'
                              : usage.storageUsagePercent >= 80
                                ? 'bg-amber-500'
                                : 'bg-[#ba0000]'
                          }`}
                          style={{
                            width: `${Math.min(100, Math.max(0, usage.storageUsagePercent))}%`,
                          }}
                        />
                      </div>
                      <p className="text-[11px] text-neutral-500">
                        {usage.isStorageLimitReached
                          ? 'Storage quota fully consumed. Remove old documents or upgrade quota.'
                          : usage.isStorageNearLimit
                            ? 'Warning: Storage is nearing allocated capacity (>80%).'
                            : 'Allocated tenant file storage capacity.'}
                      </p>
                    </div>

                    {/* Document Count Meter Card */}
                    <div className="border rounded-xl p-5 bg-white space-y-3 shadow-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-600 uppercase tracking-wider">
                          Agreements Volume
                        </span>
                        <span
                          className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                            usage.documentUsagePercent >= 90
                              ? 'bg-red-100 text-red-700'
                              : usage.documentUsagePercent >= 80
                                ? 'bg-amber-100 text-amber-700'
                                : 'bg-emerald-100 text-emerald-700'
                          }`}
                        >
                          {usage.documentUsagePercent}%
                        </span>
                      </div>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-xl font-extrabold text-neutral-900">
                          {usage.documentCount.toLocaleString()}
                        </span>
                        <span className="text-xs font-medium text-neutral-400">
                          /{' '}
                          {usage.maxDocuments > 0
                            ? usage.maxDocuments.toLocaleString()
                            : 'Unlimited'}
                        </span>
                      </div>
                      <div className="w-full bg-neutral-100 rounded-full h-2 overflow-hidden">
                        <div
                          className={`h-2 transition-all duration-300 rounded-full ${
                            usage.documentUsagePercent >= 90
                              ? 'bg-red-600'
                              : usage.documentUsagePercent >= 80
                                ? 'bg-amber-500'
                                : 'bg-[#ba0000]'
                          }`}
                          style={{
                            width: `${Math.min(100, Math.max(0, usage.documentUsagePercent))}%`,
                          }}
                        />
                      </div>
                      <p className="text-[11px] text-neutral-500">
                        {usage.isDocumentLimitReached
                          ? 'Document cap reached. You cannot create new agreements until quota increases.'
                          : 'Total agreements created and managed under this organisation.'}
                      </p>
                    </div>

                    {/* Member Seats Meter Card */}
                    <div className="border rounded-xl p-5 bg-white space-y-3 shadow-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-bold text-neutral-600 uppercase tracking-wider">
                          User Seats
                        </span>
                        <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-neutral-100 text-neutral-700">
                          {usage.maxUsers > 0
                            ? `${Math.round(((usage.activeUsersCount + usage.pendingInvitationsCount) / usage.maxUsers) * 100)}%`
                            : 'Active'}
                        </span>
                      </div>
                      <div className="flex items-baseline gap-1.5">
                        <span className="text-xl font-extrabold text-neutral-900">
                          {(
                            usage.activeUsersCount + usage.pendingInvitationsCount
                          ).toLocaleString()}
                        </span>
                        <span className="text-xs font-medium text-neutral-400">
                          / {usage.maxUsers > 0 ? usage.maxUsers.toLocaleString() : 'Unlimited'}
                        </span>
                      </div>
                      <div className="w-full bg-neutral-100 rounded-full h-2 overflow-hidden">
                        <div
                          className="h-2 bg-[#ba0000] transition-all duration-300 rounded-full"
                          style={{
                            width:
                              usage.maxUsers > 0
                                ? `${Math.min(100, Math.max(0, Math.round(((usage.activeUsersCount + usage.pendingInvitationsCount) / usage.maxUsers) * 100)))}%`
                                : '10%',
                          }}
                        />
                      </div>
                      <p className="text-[11px] text-neutral-500">
                        {usage.activeUsersCount} active members, {usage.pendingInvitationsCount}{' '}
                        pending invitations.
                      </p>
                    </div>
                  </div>
                ) : (
                  <div className="p-8 text-center text-xs text-neutral-400 bg-white border rounded-xl">
                    Loading organisation quota and usage metrics...
                  </div>
                )}
              </div>
            )}

            {/* COMPLIANCE TAB */}
            {activeTab === 'compliance' && (
              <div className="space-y-6" data-testid="compliance-form">
                <form onSubmit={handleSaveCompliance} className="space-y-4">
                  <div>
                    <h3 className="text-sm font-bold text-neutral-900">
                      Compliance & Data Lifecycle Settings
                    </h3>
                    <p className="text-xs text-neutral-500 mt-0.5">
                      Configure legal e-signature standards and document retention policies.
                    </p>
                  </div>

                  <div className="border rounded-xl p-4 bg-neutral-50 space-y-4">
                    <div>
                      <label className="block text-xs font-bold text-neutral-900 mb-1">
                        Document Retention Period (Days) *
                      </label>
                      <div className="flex items-center gap-3">
                        <input
                          type="number"
                          min={1}
                          max={365}
                          required
                          value={complianceRetentionDays}
                          onChange={(e) => setComplianceRetentionDays(Number(e.target.value))}
                          className="w-32 rounded-lg border px-3 py-1.5 text-xs bg-white font-medium"
                        />
                        <span className="text-xs text-neutral-500">
                          (Default: 30 days, Maximum: 365 days / 1 year)
                        </span>
                      </div>
                      <p className="text-[11px] text-neutral-500 mt-1">
                        Documents will be retained for this duration before automatic compliance
                        archiving.
                      </p>
                    </div>

                    <div>
                      <label className="block text-xs font-bold text-neutral-900 mb-1">
                        Allowed E-Signature Standards
                      </label>
                      <p className="text-[11px] text-neutral-500 mb-2.5">
                        Select which legal signature frameworks are permitted across agreements
                        created in this workspace.
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
                        {[
                          {
                            id: 'ESIGN',
                            title: 'US ESIGN Act',
                            desc: 'United States federal standard granting legal validity to electronic contracts and records.',
                          },
                          {
                            id: 'UETA',
                            title: 'Uniform Electronic Transactions Act',
                            desc: 'US state-level framework harmonizing electronic commerce, signatures, and document records.',
                          },
                          {
                            id: 'eIDAS_SES',
                            title: 'eIDAS Simple Electronic Signature (SES)',
                            desc: 'European Union basic electronic signature for standard commercial agreements with tamper-evident audit.',
                          },
                          {
                            id: 'eIDAS_AES',
                            title: 'eIDAS Advanced Electronic Signature (AES)',
                            desc: 'EU standard uniquely linked to the signer with cryptographic integrity and signer identification.',
                          },
                          {
                            id: 'PART_11',
                            title: 'FDA 21 CFR Part 11',
                            desc: 'US FDA regulatory standard for electronic records and signatures in life sciences and healthcare.',
                          },
                        ].map((std) => (
                          <label
                            key={std.id}
                            className={`flex items-start gap-2.5 p-3 rounded-lg border cursor-pointer transition-colors ${
                              complianceStandards.includes(std.id)
                                ? 'border-[#ba0000] bg-red-50/30'
                                : 'border-neutral-200 bg-white hover:bg-neutral-50'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={complianceStandards.includes(std.id)}
                              onChange={(e) =>
                                e.target.checked
                                  ? setComplianceStandards([...complianceStandards, std.id])
                                  : setComplianceStandards(
                                      complianceStandards.filter((s) => s !== std.id),
                                    )
                              }
                              className="mt-0.5 rounded text-[#ba0000] focus:ring-[#ba0000]"
                            />
                            <div>
                              <span className="font-bold text-neutral-900 text-xs block">
                                {std.title}
                              </span>
                              <span className="text-[11px] text-neutral-500 leading-relaxed block mt-0.5">
                                {std.desc}
                              </span>
                            </div>
                          </label>
                        ))}
                      </div>
                    </div>

                    {/* Post-Quantum Cryptographic Policy (INK-249) */}
                    <div className="space-y-3 pt-3 border-t">
                      <div>
                        <span className="text-xs font-bold text-neutral-900">
                          Cryptographic Signing &amp; Timestamp Policy
                        </span>
                        <p className="text-[11px] text-neutral-500 mt-0.5">
                          Choose default signing algorithm for new agreements. Existing signed
                          documents preserve their original algorithm and remain independently
                          verifiable.
                        </p>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[11px] font-bold text-neutral-700 mb-1">
                            Preferred Signing Algorithm (New Documents)
                          </label>
                          <select
                            value={preferredSigningAlgorithm}
                            onChange={(e) => setPreferredSigningAlgorithm(e.target.value)}
                            className="w-full rounded-lg border px-3 py-1.5 text-xs bg-white font-medium"
                          >
                            <option value="ML_DSA_65">
                              ML-DSA-65 (Recommended — Post-Quantum FIPS 204)
                            </option>
                            <option value="ML_DSA_87">
                              ML-DSA-87 (Post-Quantum CNSA 2.0 / FIPS 204)
                            </option>
                            <option value="ML_DSA_44">
                              ML-DSA-44 (Post-Quantum Compact / FIPS 204)
                            </option>
                            <option value="RSA_2048">
                              RSA-2048 (Legacy Classical Compatibility)
                            </option>
                            <option value="ECDSA_P256">ECDSA P-256 (Legacy Classical Curve)</option>
                          </select>
                        </div>
                        <div>
                          <label className="block text-[11px] font-bold text-neutral-700 mb-1">
                            RFC 3161 Timestamp Provider
                          </label>
                          <select
                            value={preferredTsaProvider}
                            onChange={(e) => setPreferredTsaProvider(e.target.value)}
                            className="w-full rounded-lg border px-3 py-1.5 text-xs bg-white font-medium"
                          >
                            <option value="BEATQUANTUM_CNSA">
                              BeatQuantum TSA (Post-Quantum ML-DSA-87)
                            </option>
                            <option value="BEATQUANTUM_EU">
                              BeatQuantum TSA (Post-Quantum SLH-DSA-SHA2-256f)
                            </option>
                            <option value="FREETSA">FreeTSA (Legacy Classical RSA/ECDSA)</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    {/* FDA 21 CFR Part 11 Specific Controls */}
                    <div className="space-y-2 pt-3 border-t">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-neutral-900">
                          21 CFR Part 11 &amp; High-Assurance Controls
                        </span>
                        {complianceStandards.includes('PART_11') && (
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800">
                            Recommended
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-neutral-500">
                        Regulatory mandates for life sciences requiring explicit signature reason
                        and identity re-authentication.
                      </p>
                      <div className="space-y-2 pt-1 pl-1">
                        <label className="flex items-center gap-2 text-xs font-semibold text-neutral-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={requireReauth}
                            onChange={(e) => setRequireReauth(e.target.checked)}
                            className="rounded text-[#ba0000] focus:ring-[#ba0000]"
                          />
                          Require re-authentication before signing documents (Password/Passcode
                          verification)
                        </label>
                        <label className="flex items-center gap-2 text-xs font-semibold text-neutral-800 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={signatureReason}
                            onChange={(e) => setSignatureReason(e.target.checked)}
                            className="rounded text-[#ba0000] focus:ring-[#ba0000]"
                          />
                          Require signer to declare explicit signature reason (e.g. &quot;I approve
                          this document&quot;)
                        </label>
                      </div>
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={isSaving}
                    className="px-4 py-2 bg-[#ba0000] text-white text-xs font-bold rounded-lg shadow-xs hover:bg-red-700 transition-colors disabled:opacity-50"
                  >
                    {isSaving ? 'Saving...' : 'Save Compliance Settings'}
                  </button>
                </form>

                {/* DANGER ZONE: PERMANENT ACCOUNT DELETION */}
                <div className="border border-red-200 bg-red-50/50 rounded-xl p-5 space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                    <div>
                      <h4 className="text-xs font-bold text-red-700 uppercase tracking-wide flex items-center gap-1.5">
                        <span>⚠️</span> Delete Account (Right to Erasure)
                      </h4>
                      <p className="text-xs text-neutral-600 mt-1">
                        Permanently delete your user account and all personal data from the
                        database. This action is irreversible. You can create a new account in the
                        future with a new email.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setDeleteAccountPassword('');
                        setDeleteAccountError('');
                        setShowDeleteAccountModal(true);
                      }}
                      className="px-3.5 py-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg transition-colors shrink-0 shadow-xs"
                    >
                      Delete Account
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      {/* Permanent Account Deletion Modal */}
      {showDeleteAccountModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="space-y-2">
              <h3 className="text-base font-bold text-red-600 flex items-center gap-2">
                <span>⚠️</span> Confirm Permanent Account Deletion
              </h3>
              <p className="text-xs text-neutral-600 leading-relaxed">
                This action is <strong>permanent and cannot be undone</strong>. Your user record,
                active sessions, and access credentials will be completely deleted from the
                database.
              </p>
            </div>

            {deleteAccountError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 font-semibold">
                {deleteAccountError}
              </div>
            )}

            <form onSubmit={handleDeleteAccount} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-neutral-800 mb-1">
                  Enter your password to confirm:
                </label>
                <input
                  type="password"
                  required
                  placeholder="Your account password..."
                  value={deleteAccountPassword}
                  onChange={(e) => setDeleteAccountPassword(e.target.value)}
                  className="w-full border border-neutral-300 rounded-lg px-3 py-2 text-xs focus:outline-none focus:border-red-500 bg-white"
                  autoFocus
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={isDeletingAccount}
                  onClick={() => setShowDeleteAccountModal(false)}
                  className="px-4 py-2 border rounded-lg text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isDeletingAccount || !deleteAccountPassword}
                  className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white text-xs font-bold rounded-lg shadow-xs transition-colors disabled:opacity-50"
                >
                  {isDeletingAccount ? 'Deleting Account...' : 'Permanently Delete My Account'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Contact Admin Modal (INK-318) */}
      {showContactAdminModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-neutral-900 flex items-center gap-2">
                <span>🛡️</span> Workspace Administrators
              </h3>
              <button
                type="button"
                onClick={() => setShowContactAdminModal(false)}
                className="text-neutral-400 hover:text-neutral-600 p-1 rounded"
              >
                ✕
              </button>
            </div>
            <p className="text-xs text-neutral-600 leading-relaxed">
              Only an organisation administrator can modify workspace settings, invite members, or
              manage policies. Reach out to one of your workspace administrators below:
            </p>
            <div className="divide-y border rounded-xl overflow-hidden max-h-60 overflow-y-auto">
              {workspaceAdmins.length > 0 ? (
                workspaceAdmins.map((adm) => (
                  <div key={adm.id} className="p-3 flex items-center justify-between">
                    <div>
                      <p className="text-xs font-bold text-neutral-900">{adm.name || adm.email}</p>
                      <p className="text-xs text-neutral-500">{adm.email}</p>
                    </div>
                    <span className="text-[10px] font-mono bg-purple-100 text-purple-800 font-bold px-2 py-0.5 rounded">
                      {adm.role}
                    </span>
                  </div>
                ))
              ) : (
                <div className="p-4 text-center text-xs text-neutral-400">
                  No administrators currently listed.
                </div>
              )}
            </div>
            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={() => setShowContactAdminModal(false)}
                className="px-4 py-2 border rounded-lg text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition-colors"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Step-up Re-Auth Modal for Admin Promotion (INK-318) */}
      {showPromoteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="space-y-2">
              <h3 className="text-base font-bold text-purple-700 flex items-center gap-2">
                <span>👑</span> Promote to Organisation Administrator
              </h3>
              <p className="text-xs text-neutral-600 leading-relaxed">
                Promoting a user to Administrator grants full authority over workspace settings,
                security policies, and team members.{' '}
                <strong>Step-up re-authentication is required.</strong> Please enter your
                administrator password to confirm.
              </p>
            </div>

            {promoteError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-700 font-semibold">
                {promoteError}
              </div>
            )}

            <form onSubmit={handleConfirmPromote} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-neutral-800 mb-1">
                  Your Administrator Password:
                </label>
                <input
                  type="password"
                  required
                  placeholder="Enter your current password..."
                  value={promotePassword}
                  onChange={(e) => setPromotePassword(e.target.value)}
                  className="w-full border border-neutral-300 rounded-lg px-3 py-2 text-xs focus:outline-none focus:border-purple-600 bg-white"
                  autoFocus
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  disabled={isPromoting}
                  onClick={() => setShowPromoteModal(false)}
                  className="px-4 py-2 border rounded-lg text-xs font-semibold text-neutral-700 hover:bg-neutral-100 transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isPromoting || !promotePassword}
                  className="px-4 py-2 bg-purple-700 hover:bg-purple-800 text-white text-xs font-bold rounded-lg shadow-xs transition-colors disabled:opacity-50"
                  data-testid="confirm-promote-btn"
                >
                  {isPromoting ? 'Verifying...' : 'Confirm Promotion'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <Footer />
    </div>
  );
}

export default function OrganisationSettingsPage() {
  return (
    <SessionGuard>
      <Suspense fallback={<div className="p-8 text-center text-neutral-500">Loading page...</div>}>
        <OrganisationSettingsContent />
      </Suspense>
    </SessionGuard>
  );
}

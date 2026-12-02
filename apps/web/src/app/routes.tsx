import type { CurrentSession } from '@divalhr/api-client';
import type { ReactNode } from 'react';
import { CallbackPage } from '../auth/CallbackPage';
import { AccessReviewPage } from '../features/access-review/AccessReviewPage';
import { WebhooksPage } from '../features/webhooks/WebhooksPage';
import { WhatsAppPage } from '../features/whatsapp/WhatsAppPage';
import { CreateOrganizationPage } from '../features/admin/CreateOrganizationPage';
import { FirstAdministratorPage } from '../features/admin/FirstAdministratorPage';
import { MyCompensationPage } from '../features/compensation/MyCompensationPage';
import { MySalaryAdvancePage } from '../features/salaryAdvance/MySalaryAdvancePage';
import { SalaryAdvanceHandoffsPage } from '../features/salaryAdvance/SalaryAdvanceHandoffsPage';
import { SalaryAdvancePoliciesPage } from '../features/salaryAdvance/SalaryAdvancePoliciesPage';
import { SalaryAdvanceRequestsPage } from '../features/salaryAdvance/SalaryAdvanceRequestsPage';
import { ContractExpirationsPage } from '../features/contracts/ContractExpirationsPage';
import { ContractTemplatePage } from '../features/contracts/ContractTemplatePage';
import { ContractTemplatesPage } from '../features/contracts/ContractTemplatesPage';
import { MyContractPage } from '../features/contracts/MyContractPage';
import { MyContractsPage } from '../features/contracts/MyContractsPage';
import { HierarchyPage } from '../features/hierarchy/HierarchyPage';
import { HomePage } from '../features/home/HomePage';
import {
  LeaveApprovalsPage,
  LeaveRoutingExceptionsPage,
  MyLeaveApprovalsPage,
} from '../features/leave/LeaveApprovalInbox';
import { LeaveApprovalSubstitutesPage } from '../features/leave/LeaveApprovalSubstitutesPage';
import { LeavePoliciesPage } from '../features/leave/LeavePoliciesPage';
import { MyLeavePage } from '../features/leave/MyLeavePage';
import { AdminTasksPage } from '../features/tasks/AdminTasksPage';
import { MyTasksPage } from '../features/tasks/MyTasksPage';
import { AdminExpensesPage } from '../features/expenses/AdminExpensesPage';
import { ExpenseApprovalsPage } from '../features/expenses/ExpenseApprovalsPage';
import { MyExpensesPage } from '../features/expenses/MyExpensesPage';
import { AttendanceReviewPage } from '../features/schedules/AttendanceReviewPage';
import {
  OperationsStatusPage,
  TeamOperationsPage,
} from '../features/operations/OperationsStatusPage';
import { MyAttendancePage } from '../features/schedules/MyAttendancePage';
import { MySchedulePage } from '../features/schedules/MySchedulePage';
import { MyTimesheetsPage } from '../features/schedules/MyTimesheetsPage';
import { ScheduleSubstitutionApprovalsPage } from '../features/schedules/ScheduleSubstitutionApprovalsPage';
import { TeamAttendancePage } from '../features/schedules/TeamAttendancePage';
import { TimeApprovalsPage } from '../features/schedules/TimeApprovalsPage';
import { PayrollPreparationPage } from '../features/payroll/PayrollPreparationPage';
import { PayrollRunDetailPage } from '../features/payrollRuns/PayrollRunDetailPage';
import { PayrollRunsPage } from '../features/payrollRuns/PayrollRunsPage';
import { ApprovalReviewPage } from '../features/payslips/ApprovalReviewPage';
import {
  MyPayslipPage,
  MyPayslipsPage,
  PackagePayslipPage,
} from '../features/payslips/MyPayslipsPage';
import { PackageDetailPage } from '../features/payslips/PackageDetailPage';
import { PackageListPage } from '../features/payslips/PackageListPage';
import { MyPaymentDestinationPage } from '../features/payments/MyPaymentDestinationPage';
import { PaymentBatchDetailPage } from '../features/payments/PaymentBatchDetailPage';
import { AccountingJournalDetailPage } from '../features/accounting/AccountingJournalDetailPage';
import { AccountingMappingsPage } from '../features/accounting/AccountingMappingsPage';
import { StatutoryPackDetailPage } from '../features/statutoryPacks/StatutoryPackDetailPage';
import { StatutoryPacksPage } from '../features/statutoryPacks/StatutoryPacksPage';
import { StatutoryProfilePage } from '../features/statutory/StatutoryProfilePage';
import { StatutoryRunPage } from '../features/statutory/StatutoryRunPage';
import { TimeExportsPage } from '../features/schedules/TimeExportsPage';
import { TimesheetsPage } from '../features/schedules/TimesheetsPage';
import { WorkSchedulesPage } from '../features/schedules/WorkSchedulesPage';
import { AcceptInvitationPage } from '../features/invitation/AcceptInvitationPage';
import { EmployeeDirectoryPage } from '../features/people/EmployeeDirectoryPage';
import { EmployeeImportPage } from '../features/people/EmployeeImportPage';
import { EmployeeProfilePage } from '../features/people/EmployeeProfilePage';
import { PartnerApplicationDetailPage } from '../features/partners/PartnerApplicationDetailPage';
import { PartnerApplicationsPage } from '../features/partners/PartnerApplicationsPage';
import { CataloguePage } from '../features/partners/CataloguePage';
import { PartnerAccountDetailPage } from '../features/partners/PartnerAccountDetailPage';
import { PartnerAccountsPage } from '../features/partners/PartnerAccountsPage';
import { PartnerProductPage } from '../features/partners/PartnerProductPage';
import { EvaluationRequestPage } from '../features/evaluation/EvaluationRequestPage';
import { PartnerApplyPage } from '../features/partners/PartnerApplyPage';
import { LegalPage } from '../features/commercial/LegalPage';
import { MyReferralDetailPage } from '../features/partners/MyReferralDetailPage';
import { MyPrivacyPage } from '../features/privacy/MyPrivacyPage';
import { PlatformPrivacyPage } from '../features/privacy/PlatformPrivacyPage';
import { MyReferralsPage } from '../features/partners/MyReferralsPage';
import { PartnerProductReferralPage } from '../features/partners/PartnerProductReferralPage';
import { PartnerProductsPage } from '../features/partners/PartnerProductsPage';
import { PlatformReferralDetailPage } from '../features/partners/PlatformReferralDetailPage';
import { PlatformReferralsPage } from '../features/partners/PlatformReferralsPage';
import { StatusPage } from '../features/status/StatusPage';
import { UsersPage } from '../features/users/UsersPage';

export type Role = CurrentSession['roles'][number];

/** A breadcrumb step: a translation key, and a path when the step is a page of its own. */
export interface CrumbDef {
  key: string;
  to?: string;
}

/**
 * UI-001 route registry. Presentation metadata only: the guard it names is the same usability
 * guard as before, and the Core API authorizes every request. URLs are unchanged.
 */
export interface AppRoute {
  path: string;
  element: ReactNode;
  /** Pages for one role, wrapped in that role's existing guard with these message keys. */
  access?: { role: Role; deniedKey: string; signInKey: string };
  /** Public flows render without the signed-in sidebar and user menu, even when signed in. */
  frame?: 'public';
  /** UI-002: anonymous visitors see this route in the landing-page frame (D1). */
  anonymousFrame?: 'landing';
  crumbs?: CrumbDef[];
}

const HOME: CrumbDef = { key: 'nav.home', to: '/' };
const PEOPLE: CrumbDef = { key: 'nav.groups.people' };
const ORGANIZATION: CrumbDef = { key: 'nav.groups.organization' };
const DOCUMENTS: CrumbDef = { key: 'nav.groups.documents' };
const OPERATIONS: CrumbDef = { key: 'nav.groups.operations' };
const PAYROLL: CrumbDef = { key: 'nav.groups.payroll' };
const ACCESS: CrumbDef = { key: 'nav.groups.access' };
const INTEGRATIONS: CrumbDef = { key: 'nav.groups.integrations' };
const PLATFORM: CrumbDef = { key: 'nav.groups.platform' };
const MY_SPACE: CrumbDef = { key: 'nav.groups.mySpace' };

const tenantAdmin = (deniedKey: string, signInKey: string) =>
  ({ role: 'tenant-admin', deniedKey, signInKey }) as const;

export const ROUTES: AppRoute[] = [
  { path: '/', element: <HomePage />, anonymousFrame: 'landing' },
  { path: '/status', element: <StatusPage />, crumbs: [HOME, { key: 'nav.status' }] },
  {
    path: '/admin/organizations/new',
    element: <CreateOrganizationPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'createOrganization.unauthorized',
      signInKey: 'createOrganization.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.platformAdmin' }],
  },
  {
    path: '/admin/organizations/first-admin',
    element: <FirstAdministratorPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'firstAdmin.unauthorized',
      signInKey: 'firstAdmin.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.firstAdmin' }],
  },
  {
    path: '/admin/partner-applications',
    element: <PartnerApplicationsPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'partners.review.unauthorized',
      signInKey: 'partners.review.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerApplications' }],
  },
  {
    path: '/admin/partner-applications/:reference',
    element: <PartnerApplicationDetailPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'partners.review.unauthorized',
      signInKey: 'partners.review.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerApplications', to: '/admin/partner-applications' }],
  },
  {
    path: '/admin/partners',
    element: <PartnerAccountsPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'accounts.unauthorized',
      signInKey: 'accounts.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerAccounts' }],
  },
  {
    path: '/admin/partners/:reference',
    element: <PartnerAccountDetailPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'accounts.unauthorized',
      signInKey: 'accounts.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerAccounts', to: '/admin/partners' }],
  },
  {
    path: '/admin/partners/:reference/products/:code',
    element: <PartnerProductPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'accounts.unauthorized',
      signInKey: 'accounts.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerAccounts', to: '/admin/partners' }],
  },
  {
    path: '/admin/catalogue',
    element: <CataloguePage audience="tenant" />,
    access: tenantAdmin('catalogue.unauthorized', 'catalogue.signInRequired'),
    crumbs: [HOME, ORGANIZATION, { key: 'nav.catalogue' }],
  },
  {
    path: '/me/catalogue',
    element: <CataloguePage audience="employee" />,
    access: {
      role: 'employee',
      deniedKey: 'catalogue.unauthorized',
      signInKey: 'catalogue.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myCatalogue' }],
  },
  {
    path: '/me/partner-products',
    element: <PartnerProductsPage />,
    access: {
      role: 'employee',
      deniedKey: 'referrals.employee.unauthorized',
      signInKey: 'referrals.employee.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPartnerProducts' }],
  },
  {
    path: '/me/partner-products/:productId',
    element: <PartnerProductReferralPage />,
    access: {
      role: 'employee',
      deniedKey: 'referrals.employee.unauthorized',
      signInKey: 'referrals.employee.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPartnerProducts', to: '/me/partner-products' }],
  },
  {
    path: '/me/partner-requests',
    element: <MyReferralsPage />,
    access: {
      role: 'employee',
      deniedKey: 'referrals.employee.unauthorized',
      signInKey: 'referrals.employee.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPartnerRequests' }],
  },
  {
    path: '/me/partner-requests/:referralId',
    element: <MyReferralDetailPage />,
    access: {
      role: 'employee',
      deniedKey: 'referrals.employee.unauthorized',
      signInKey: 'referrals.employee.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPartnerRequests', to: '/me/partner-requests' }],
  },
  {
    path: '/me/privacy',
    element: <MyPrivacyPage />,
    access: {
      role: 'employee',
      deniedKey: 'privacy.my.unauthorized',
      signInKey: 'privacy.my.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPrivacy' }],
  },
  {
    path: '/admin/privacy',
    element: <PlatformPrivacyPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'privacy.platform.unauthorized',
      signInKey: 'privacy.platform.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.privacyGovernance' }],
  },
  {
    path: '/admin/partner-referrals',
    element: <PlatformReferralsPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'referrals.platform.unauthorized',
      signInKey: 'referrals.platform.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerReferrals' }],
  },
  {
    path: '/admin/partner-referrals/:referralId',
    element: <PlatformReferralDetailPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'referrals.platform.unauthorized',
      signInKey: 'referrals.platform.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.partnerReferrals', to: '/admin/partner-referrals' }],
  },
  {
    path: '/admin/statutory-packs',
    element: <StatutoryPacksPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'statutoryPacks.unauthorized',
      signInKey: 'statutoryPacks.signInRequired',
    },
    crumbs: [HOME, PLATFORM, { key: 'nav.statutoryPacks' }],
  },
  {
    path: '/admin/statutory-packs/:packCode/:version',
    element: <StatutoryPackDetailPage />,
    access: {
      role: 'platform-admin',
      deniedKey: 'statutoryPacks.unauthorized',
      signInKey: 'statutoryPacks.signInRequired',
    },
    crumbs: [
      HOME,
      PLATFORM,
      { key: 'nav.statutoryPacks', to: '/admin/statutory-packs' },
      { key: 'shell.crumb.statutoryPack' },
    ],
  },
  {
    path: '/admin/hierarchy',
    element: <HierarchyPage />,
    access: tenantAdmin('hierarchy.unauthorized', 'hierarchy.signInRequired'),
    crumbs: [HOME, ORGANIZATION, { key: 'nav.hierarchy' }],
  },
  {
    path: '/admin/users',
    element: <UsersPage />,
    access: tenantAdmin('users.unauthorized', 'users.signInRequired'),
    crumbs: [HOME, ACCESS, { key: 'nav.users' }],
  },
  {
    path: '/admin/access',
    element: <AccessReviewPage />,
    access: tenantAdmin('accessReview.unauthorized', 'accessReview.signInRequired'),
    crumbs: [HOME, ACCESS, { key: 'nav.accessReview' }],
  },
  {
    path: '/admin/webhooks',
    element: <WebhooksPage />,
    access: tenantAdmin('webhooks.unauthorized', 'webhooks.signInRequired'),
    crumbs: [HOME, INTEGRATIONS, { key: 'nav.webhooks' }],
  },
  {
    path: '/admin/integrations/whatsapp',
    element: <WhatsAppPage />,
    access: tenantAdmin('whatsapp.unauthorized', 'whatsapp.signInRequired'),
    crumbs: [HOME, INTEGRATIONS, { key: 'nav.whatsapp' }],
  },
  {
    path: '/admin/people',
    element: <EmployeeDirectoryPage />,
    access: tenantAdmin('employees.unauthorized', 'employees.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.employees' }],
  },
  {
    path: '/admin/people/:employeeId',
    element: <EmployeeProfilePage />,
    access: tenantAdmin('employees.unauthorized', 'employees.signInRequired'),
    crumbs: [
      HOME,
      PEOPLE,
      { key: 'nav.employees', to: '/admin/people' },
      { key: 'shell.crumb.employeeRecord' },
    ],
  },
  {
    path: '/admin/people/import',
    element: <EmployeeImportPage />,
    access: tenantAdmin('employeeImport.unauthorized', 'employeeImport.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.employeeImport' }],
  },
  {
    path: '/admin/leave-policies',
    element: <LeavePoliciesPage />,
    access: tenantAdmin('leavePolicies.unauthorized', 'leavePolicies.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.leavePolicies' }],
  },
  {
    path: '/admin/leave-approvals',
    element: <LeaveApprovalsPage />,
    access: tenantAdmin('leaveApprovals.admin.unauthorized', 'leaveApprovals.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.leaveApprovals' }],
  },
  {
    path: '/admin/leave-routing-exceptions',
    element: <LeaveRoutingExceptionsPage />,
    access: tenantAdmin('leaveApprovals.exception.unauthorized', 'leaveApprovals.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.leaveRoutingExceptions' }],
  },
  {
    path: '/admin/leave-approval-substitutes',
    element: <LeaveApprovalSubstitutesPage />,
    access: tenantAdmin('leaveSubstitutes.unauthorized', 'leaveSubstitutes.signInRequired'),
    crumbs: [HOME, PEOPLE, { key: 'nav.leaveApprovalSubstitutes' }],
  },
  {
    path: '/admin/work-schedules',
    element: <WorkSchedulesPage />,
    access: tenantAdmin('workSchedules.unauthorized', 'workSchedules.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.workSchedules' }],
  },
  {
    path: '/admin/operations',
    element: <OperationsStatusPage />,
    access: tenantAdmin('operationsStatus.unauthorized', 'operationsStatus.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.operationsStatus' }],
  },
  {
    path: '/admin/tasks',
    element: <AdminTasksPage />,
    access: tenantAdmin('tasks.admin.unauthorized', 'tasks.admin.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.tasks' }],
  },
  {
    path: '/admin/expenses',
    element: <AdminExpensesPage />,
    access: tenantAdmin('expenses.admin.unauthorized', 'expenses.admin.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.expenses' }],
  },
  {
    path: '/admin/attendance-review',
    element: <AttendanceReviewPage />,
    access: tenantAdmin('attendanceReview.unauthorized', 'attendanceReview.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.attendanceReview' }],
  },
  {
    path: '/admin/timesheets',
    element: <TimesheetsPage />,
    access: tenantAdmin('timesheets.unauthorized', 'timesheets.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.timesheets' }],
  },
  {
    path: '/admin/time-exports',
    element: <TimeExportsPage />,
    access: tenantAdmin('timeExports.unauthorized', 'timeExports.signInRequired'),
    crumbs: [HOME, OPERATIONS, { key: 'nav.timeExports' }],
  },
  {
    path: '/admin/payroll-preparation',
    element: <PayrollPreparationPage />,
    access: tenantAdmin('payrollPreparation.unauthorized', 'payrollPreparation.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.payrollPreparation' }],
  },
  {
    path: '/admin/payroll-runs',
    element: <PayrollRunsPage />,
    access: tenantAdmin('payrollRuns.unauthorized', 'payrollRuns.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.payrollRuns' }],
  },
  {
    path: '/admin/payroll-runs/:legalEntityId/:runId',
    element: <PayrollRunDetailPage />,
    access: tenantAdmin('payrollRuns.unauthorized', 'payrollRuns.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollRuns', to: '/admin/payroll-runs' },
      { key: 'shell.crumb.payrollRun' },
    ],
  },
  {
    path: '/admin/payroll-runs/:legalEntityId/:runId/statutory',
    element: <StatutoryRunPage />,
    access: tenantAdmin('statutory.unauthorized', 'statutory.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollRuns', to: '/admin/payroll-runs' },
      { key: 'shell.crumb.statutoryPreview' },
    ],
  },
  {
    path: '/admin/payroll-runs/:legalEntityId/:runId/statutory/:calculationId/approval',
    element: <ApprovalReviewPage />,
    access: tenantAdmin('payrollPackages.unauthorized', 'payrollPackages.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollRuns', to: '/admin/payroll-runs' },
      { key: 'shell.crumb.payrollApproval' },
    ],
  },
  {
    path: '/admin/salary-advance-policies',
    element: <SalaryAdvancePoliciesPage />,
    access: tenantAdmin('salaryAdvance.unauthorized', 'salaryAdvance.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.salaryAdvancePolicies' }],
  },
  {
    path: '/admin/salary-advance-requests',
    element: <SalaryAdvanceRequestsPage />,
    access: tenantAdmin('salaryAdvance.unauthorized', 'salaryAdvance.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.salaryAdvanceRequests' }],
  },
  {
    path: '/admin/salary-advance-handoffs',
    element: <SalaryAdvanceHandoffsPage />,
    access: tenantAdmin('salaryAdvance.unauthorized', 'salaryAdvance.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.salaryAdvanceHandoffs' }],
  },
  {
    path: '/admin/payroll-packages',
    element: <PackageListPage />,
    access: tenantAdmin('payrollPackages.unauthorized', 'payrollPackages.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.payrollPackages' }],
  },
  {
    path: '/admin/payroll-packages/:legalEntityId/:packageId',
    element: <PackageDetailPage />,
    access: tenantAdmin('payrollPackages.unauthorized', 'payrollPackages.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollPackages', to: '/admin/payroll-packages' },
      { key: 'shell.crumb.payrollPackage' },
    ],
  },
  {
    path: '/admin/payment-batches/:legalEntityId/:batchId',
    element: <PaymentBatchDetailPage />,
    access: tenantAdmin('payments.unauthorized', 'payments.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollPackages', to: '/admin/payroll-packages' },
      { key: 'shell.crumb.paymentBatch' },
    ],
  },
  {
    path: '/admin/accounting-journals/:legalEntityId/:journalId',
    element: <AccountingJournalDetailPage />,
    access: tenantAdmin('accounting.unauthorized', 'accounting.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollPackages', to: '/admin/payroll-packages' },
      { key: 'shell.crumb.accountingJournal' },
    ],
  },
  {
    path: '/admin/accounting-mappings',
    element: <AccountingMappingsPage />,
    access: tenantAdmin('accounting.unauthorized', 'accounting.signInRequired'),
    crumbs: [HOME, PAYROLL, { key: 'nav.accountingMappings' }],
  },
  {
    path: '/admin/payroll-packages/:legalEntityId/:packageId/payslips/:payslipId',
    element: <PackagePayslipPage />,
    access: tenantAdmin('payrollPackages.unauthorized', 'payrollPackages.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollPackages', to: '/admin/payroll-packages' },
      { key: 'shell.crumb.payslip' },
    ],
  },
  {
    path: '/admin/people/:employeeId/statutory-profile',
    element: <StatutoryProfilePage />,
    access: tenantAdmin('statutory.unauthorized', 'statutory.signInRequired'),
    crumbs: [
      HOME,
      PAYROLL,
      { key: 'nav.payrollRuns', to: '/admin/payroll-runs' },
      { key: 'shell.crumb.statutoryProfile' },
    ],
  },
  {
    path: '/admin/contract-templates',
    element: <ContractTemplatesPage />,
    access: tenantAdmin('contracts.unauthorized', 'contracts.signInRequired'),
    crumbs: [HOME, DOCUMENTS, { key: 'nav.contractTemplates' }],
  },
  {
    path: '/admin/contract-templates/:templateId',
    element: <ContractTemplatePage />,
    access: tenantAdmin('contracts.unauthorized', 'contracts.signInRequired'),
    crumbs: [
      HOME,
      DOCUMENTS,
      { key: 'nav.contractTemplates', to: '/admin/contract-templates' },
      { key: 'shell.crumb.contractTemplate' },
    ],
  },
  {
    path: '/admin/contract-expirations',
    element: <ContractExpirationsPage />,
    access: tenantAdmin('contractExpirations.unauthorized', 'contractExpirations.signInRequired'),
    crumbs: [HOME, DOCUMENTS, { key: 'nav.contractExpirations' }],
  },
  {
    path: '/me/contracts',
    element: <MyContractsPage />,
    access: {
      role: 'employee',
      deniedKey: 'contracts.my.unauthorized',
      signInKey: 'contracts.my.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myContracts' }],
  },
  {
    path: '/me/contracts/:contractId',
    element: <MyContractPage />,
    access: {
      role: 'employee',
      deniedKey: 'contracts.my.unauthorized',
      signInKey: 'contracts.my.signInRequired',
    },
    crumbs: [
      HOME,
      MY_SPACE,
      { key: 'nav.myContracts', to: '/me/contracts' },
      { key: 'shell.crumb.contract' },
    ],
  },
  {
    path: '/me/schedule',
    element: <MySchedulePage />,
    access: {
      role: 'employee',
      deniedKey: 'mySchedule.unauthorized',
      signInKey: 'mySchedule.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.mySchedule' }],
  },
  {
    path: '/me/attendance',
    element: <MyAttendancePage />,
    access: {
      role: 'employee',
      deniedKey: 'attendance.unauthorized',
      signInKey: 'attendance.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myAttendance' }],
  },
  {
    path: '/me/timesheets',
    element: <MyTimesheetsPage />,
    access: {
      role: 'employee',
      deniedKey: 'myTimesheets.unauthorized',
      signInKey: 'myTimesheets.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myTimesheets' }],
  },
  {
    path: '/me/time-approvals',
    element: <TimeApprovalsPage />,
    access: {
      role: 'employee',
      deniedKey: 'timeApprovals.unauthorized',
      signInKey: 'timeApprovals.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.timeApprovals' }],
  },
  {
    path: '/me/team-operations',
    element: <TeamOperationsPage />,
    access: {
      role: 'employee',
      deniedKey: 'teamOperations.unauthorized',
      signInKey: 'teamOperations.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.teamOperations' }],
  },
  {
    path: '/me/team-attendance',
    element: <TeamAttendancePage />,
    access: {
      role: 'employee',
      deniedKey: 'teamAttendance.unauthorized',
      signInKey: 'teamAttendance.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.teamAttendance' }],
  },
  {
    path: '/me/schedule/substitutions',
    element: <ScheduleSubstitutionApprovalsPage />,
    access: {
      role: 'employee',
      deniedKey: 'scheduleSubstitutions.unauthorized',
      signInKey: 'scheduleSubstitutions.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myScheduleSubstitutions' }],
  },
  {
    path: '/me/leave',
    element: <MyLeavePage />,
    access: {
      role: 'employee',
      deniedKey: 'myLeave.unauthorized',
      signInKey: 'myLeave.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myLeave' }],
  },
  {
    path: '/me/leave/approvals',
    element: <MyLeaveApprovalsPage />,
    access: {
      role: 'employee',
      deniedKey: 'leaveApprovals.manager.unauthorized',
      signInKey: 'leaveApprovals.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myLeaveApprovals' }],
  },
  {
    path: '/me/tasks',
    element: <MyTasksPage />,
    access: {
      role: 'employee',
      deniedKey: 'tasks.me.unauthorized',
      signInKey: 'tasks.me.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myTasks' }],
  },
  {
    path: '/me/expenses',
    element: <MyExpensesPage />,
    access: {
      role: 'employee',
      deniedKey: 'expenses.me.unauthorized',
      signInKey: 'expenses.me.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myExpenses' }],
  },
  {
    path: '/me/compensation',
    element: <MyCompensationPage />,
    access: {
      role: 'employee',
      deniedKey: 'compensation.me.unauthorized',
      signInKey: 'compensation.me.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myCompensation' }],
  },
  {
    path: '/me/salary-advance',
    element: <MySalaryAdvancePage />,
    access: {
      role: 'employee',
      deniedKey: 'salaryAdvance.me.unauthorized',
      signInKey: 'salaryAdvance.me.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.mySalaryAdvance' }],
  },
  {
    path: '/me/payment-destination',
    element: <MyPaymentDestinationPage />,
    access: {
      role: 'employee',
      deniedKey: 'payments.my.unauthorized',
      signInKey: 'payments.my.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPaymentDestination' }],
  },
  {
    path: '/me/payslips',
    element: <MyPayslipsPage />,
    access: {
      role: 'employee',
      deniedKey: 'payslips.my.unauthorized',
      signInKey: 'payslips.my.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.myPayslips' }],
  },
  {
    path: '/me/payslips/:payslipId',
    element: <MyPayslipPage />,
    access: {
      role: 'employee',
      deniedKey: 'payslips.my.unauthorized',
      signInKey: 'payslips.my.signInRequired',
    },
    crumbs: [
      HOME,
      MY_SPACE,
      { key: 'nav.myPayslips', to: '/me/payslips' },
      { key: 'shell.crumb.payslip' },
    ],
  },
  {
    path: '/me/expense-approvals',
    element: <ExpenseApprovalsPage />,
    access: {
      role: 'employee',
      deniedKey: 'expenses.approvals.unauthorized',
      signInKey: 'expenses.approvals.signInRequired',
    },
    crumbs: [HOME, MY_SPACE, { key: 'nav.expenseApprovals' }],
  },
  { path: '/invitation', element: <AcceptInvitationPage />, frame: 'public' },
  { path: '/partners/apply', element: <PartnerApplyPage />, frame: 'public' },
  // LAUNCH-003: the one evaluation, demonstration and availability request flow.
  {
    path: '/evaluation',
    element: <EvaluationRequestPage />,
    frame: 'public',
    anonymousFrame: 'landing',
  },
  // LAUNCH-004: pilot documents, shown in the commercial frame to anonymous visitors.
  { path: '/legal/privacy', element: <LegalPage kind="privacy" />, anonymousFrame: 'landing' },
  { path: '/legal/terms', element: <LegalPage kind="terms" />, anonymousFrame: 'landing' },
  {
    path: '/legal/accessibility',
    element: <LegalPage kind="accessibility" />,
    anonymousFrame: 'landing',
  },
  { path: '/auth/callback', element: <CallbackPage />, frame: 'public' },
];

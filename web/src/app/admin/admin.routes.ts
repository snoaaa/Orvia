import { Routes } from '@angular/router';

// Project import
import {
  portalLandingGuard,
  portalPermissionGuard,
  portalProfileGuard
} from './identity/guards/portal-permission.guard';
import { apiPermissionGuard } from './documents/shared/api-permissions.util';
import { AdminLayout } from './theme/layouts/admin-layout/admin-layout.component';
import { PERMISSION_MENU_MAP } from './theme/layouts/admin-layout/navigation/navigation';
import { GuestLayoutComponent } from './theme/layouts/guest-layout/guest-layout.component';

export const adminRoutes: Routes = [
  {
    path: '',
    component: AdminLayout,
    children: [
      {
        path: '',
        canActivate: [portalLandingGuard],
        loadComponent: () =>
          import('./identity/components/not-allowed/not-allowed.component').then(
            (c) => c.NotAllowedComponent
          ),
        pathMatch: 'full'
      },
      {
        path: 'dashboard/default',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['dashboard'])],
        loadComponent: () =>
          import('./demo/dashboard/default/default.component').then((c) => c.DefaultComponent)
      },
      {
        path: 'profile',
        canActivate: [portalProfileGuard],
        data: {
          sectionId: 'profile',
          title: 'My Profile',
          description: 'Manage your name and profile picture, and view your role-specific details.'
        },
        loadComponent: () =>
          import('./identity/profile/user-profile.component').then((c) => c.UserProfileComponent)
      },
      {
        path: 'schools',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['schools'])],
        data: {
          sectionId: 'schools',
          title: 'Schools',
          description: 'Manage institutions and their allowed email domains.'
        },
        loadComponent: () =>
          import('./identity/schools/school-list/school-list.component').then(
            (c) => c.SchoolListComponent
          )
      },
      {
        // #54: creating a school is platform-only (`POST /schools` needs `schools:create`).
        path: 'schools/new',
        canActivate: [apiPermissionGuard('schools:create')],
        data: {
          sectionId: 'schools',
          title: 'New School',
          description: 'Register an institution and the email domains it allows.'
        },
        loadComponent: () =>
          import('./identity/schools/school-edit/school-edit.component').then(
            (c) => c.SchoolEditComponent
          )
      },
      {
        // #54: a school admin may edit their own school (`PATCH /schools/{id}` needs `schools:update`).
        path: 'schools/:id/edit',
        canActivate: [apiPermissionGuard('schools:update')],
        data: {
          sectionId: 'schools',
          title: 'Edit School',
          description: 'Update an institution and its allowed email domains.'
        },
        loadComponent: () =>
          import('./identity/schools/school-edit/school-edit.component').then(
            (c) => c.SchoolEditComponent
          )
      },
      {
        // Read-only school details (`GET /schools/{id}`, needs `schools:read`).
        path: 'schools/:id',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['schools'])],
        data: {
          sectionId: 'schools',
          title: 'School details',
          description: 'Read-only overview of an institution, its domains, limits and capabilities.'
        },
        loadComponent: () =>
          import('./identity/schools/school-detail/school-detail.component').then(
            (c) => c.SchoolDetailComponent
          )
      },
      {
        path: 'users',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['users'])],
        loadComponent: () =>
          import('./identity/users/user-list/user-list.component').then((c) => c.UserListComponent)
      },
      {
        // #58: how a new person joins the application (needs users:invite).
        path: 'users/invite',
        canActivate: [apiPermissionGuard('users:invite')],
        data: {
          sectionId: 'users',
          title: 'Invite a User',
          description: 'Invite a person into a school, with a role and an optional group.'
        },
        loadComponent: () =>
          import('./identity/users/user-invite/user-invite.component').then((c) => c.UserInviteComponent)
      },
      {
        path: 'users/:id',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['users'])],
        loadComponent: () =>
          import('./identity/users/user-edit/user-edit.component').then((c) => c.UserEditComponent)
      },
      {
        path: 'roles',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['roles'])],
        loadComponent: () =>
          import('./identity/roles/role-list/role-list.component').then((c) => c.RoleListComponent)
      },
      {
        path: 'roles/create',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['roles'])],
        loadComponent: () =>
          import('./identity/roles/role-edit/role-edit.component').then((c) => c.RoleEditComponent)
      },
      {
        path: 'roles/:id',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['roles'])],
        loadComponent: () =>
          import('./identity/roles/role-edit/role-edit.component').then((c) => c.RoleEditComponent)
      },
      {
        path: 'roles/:id/edit',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['roles'])],
        loadComponent: () =>
          import('./identity/roles/role-edit/role-edit.component').then((c) => c.RoleEditComponent)
      },
      {
        path: 'assignments',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['assignments'])],
        loadComponent: () =>
          import('./identity/users/user-list/user-list.component').then((c) => c.UserListComponent)
      },
      {
        // #56: groups (classes, departments, teams) with their rosters and creator.
        path: 'groups',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['groups'])],
        data: {
          sectionId: 'groups',
          title: 'Groups',
          description: 'Classes, departments and teams, their members and who created them.'
        },
        loadComponent: () =>
          import('./identity/groups/group-list/group-list.component').then(
            (c) => c.GroupListComponent
          )
      },
      {
        path: 'groups/new',
        canActivate: [apiPermissionGuard('groups:create')],
        data: {
          sectionId: 'groups',
          title: 'New Group',
          description: 'Create a class, a department or a team.'
        },
        loadComponent: () =>
          import('./identity/groups/group-edit/group-edit.component').then(
            (c) => c.GroupEditComponent
          )
      },
      {
        path: 'groups/:id/edit',
        canActivate: [apiPermissionGuard('groups:update')],
        data: {
          sectionId: 'groups',
          title: 'Edit Group',
          description: 'Rename a group or change its type.'
        },
        loadComponent: () =>
          import('./identity/groups/group-edit/group-edit.component').then(
            (c) => c.GroupEditComponent
          )
      },
      {
        path: 'groups/:id/members',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['groups'])],
        data: {
          sectionId: 'groups',
          title: 'Group Members',
          description: 'The roster of a group: who is in it, and since when.'
        },
        loadComponent: () =>
          import('./identity/groups/group-members/group-members.component').then(
            (c) => c.GroupMembersComponent
          )
      },
      {
        path: 'spaces',
        // Read-only users (spaces:read) see the list without its actions; same rule as GET /documents/spaces.
        canActivate: [apiPermissionGuard('spaces:read', 'documents:manage')],
        loadComponent: () =>
          import('./documents/spaces/space-list/space-list.component').then(
            (c) => c.SpaceListComponent
          )
      },
      {
        path: 'spaces/new',
        canActivate: [apiPermissionGuard('spaces:create')],
        loadComponent: () =>
          import('./documents/spaces/space-edit/space-edit.component').then(
            (c) => c.SpaceEditComponent
          )
      },
      {
        path: 'spaces/:spaceId/documents',
        // Readers open documents; managers also edit and delete them (same rules as the API).
        canActivate: [apiPermissionGuard('documents:read', 'documents:manage')],
        loadComponent: () =>
          import('./documents/space-documents/space-document-list/space-document-list.component').then(
            (c) => c.SpaceDocumentListComponent
          )
      },
      {
        path: 'spaces/:id/edit',
        canActivate: [apiPermissionGuard('spaces:update')],
        loadComponent: () =>
          import('./documents/spaces/space-edit/space-edit.component').then(
            (c) => c.SpaceEditComponent
          )
      },
      {
        path: 'documents',
        // Processing overview (#118): every document the user manages, by processing state.
        canActivate: [apiPermissionGuard('documents:manage')],
        loadComponent: () =>
          import('./documents/processing/processing-overview/processing-overview.component').then(
            (c) => c.ProcessingOverviewComponent
          )
      },
      {
        path: 'search',
        // Corpus search (#282): the people who manage documents, not students or guests.
        canActivate: [apiPermissionGuard('documents:manage')],
        loadComponent: () =>
          import('./documents/search/document-search/document-search.component').then(
            (c) => c.DocumentSearchComponent
          )
      },
      {
        path: 'ar/fiches',
        // AR assistance (spec §8): fiche/step management for ar:manage holders.
        canActivate: [apiPermissionGuard('ar:manage')],
        data: {
          sectionId: 'ar',
          title: 'AR fiches',
          description: 'Manage AR fiches, steps, markers and reference images.'
        },
        loadComponent: () =>
          import('./ar/fiches/ar-fiches-list/ar-fiches-list.component').then(
            (c) => c.ArFichesListComponent
          )
      },
      {
        path: 'ar/fiches/new',
        canActivate: [apiPermissionGuard('ar:manage')],
        data: {
          sectionId: 'ar',
          title: 'New AR fiche',
          description: 'Create an AR fiche with its ordered steps.'
        },
        loadComponent: () =>
          import('./ar/fiches/ar-fiche-edit/ar-fiche-edit.component').then(
            (c) => c.ArFicheEditComponent
          )
      },
      {
        path: 'ar/fiches/:id',
        canActivate: [apiPermissionGuard('ar:manage')],
        data: {
          sectionId: 'ar',
          title: 'Edit AR fiche',
          description: 'Edit the fiche, its steps, marker and reference image.'
        },
        loadComponent: () =>
          import('./ar/fiches/ar-fiche-edit/ar-fiche-edit.component').then(
            (c) => c.ArFicheEditComponent
          )
      },
      {
        path: 'ar/interventions',
        canActivate: [apiPermissionGuard('ar:manage')],
        data: {
          sectionId: 'ar',
          title: 'AR interventions',
          description: 'Field interventions recorded from the AR mode, with confirmed steps and photos.'
        },
        loadComponent: () =>
          import('./ar/interventions/ar-interventions-list/ar-interventions-list.component').then(
            (c) => c.ArInterventionsListComponent
          )
      },
      {
        path: 'documents/upload',
        canActivate: [apiPermissionGuard('documents:manage')],
        loadComponent: () =>
          import('./documents/document-upload/document-upload/document-upload.component').then(
            (c) => c.DocumentUploadComponent
          )
      },
      {
        path: 'documents/:documentId/versions',
        canActivate: [apiPermissionGuard('documents:manage')],
        loadComponent: () =>
          import('./documents/document-versions/document-versions/document-versions.component').then(
            (c) => c.DocumentVersionsComponent
          )
      },
      {
        path: 'documents/:documentId/access',
        canActivate: [apiPermissionGuard('documents:manage')],
        loadComponent: () =>
          import('./documents/document-access/document-access/document-access.component').then(
            (c) => c.DocumentAccessComponent
          )
      },
      {
        path: 'conversations',
        // Conversation monitoring (#129): platform and school admins, like the monitoring API (metrics:view).
        canActivate: [apiPermissionGuard('metrics:view')],
        loadComponent: () =>
          import(
            './conversations/monitoring/conversation-monitoring/conversation-monitoring.component'
          ).then((c) => c.ConversationMonitoringComponent)
      },
      {
        path: 'conversations/:id',
        canActivate: [apiPermissionGuard('metrics:view')],
        loadComponent: () =>
          import(
            './conversations/monitoring/monitored-conversation/monitored-conversation.component'
          ).then((c) => c.MonitoredConversationComponent)
      },
      {
        path: 'metrics',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['metrics'])],
        data: {
          sectionId: 'metrics',
          title: 'Metrics',
          description: 'Track RAG latency, requests, and quality telemetry.'
        },
        loadComponent: () =>
          import('./identity/components/portal-section/portal-section.component').then(
            (c) => c.PortalSectionComponent
          )
      },
      {
        path: 'audit',
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['audit'])],
        data: {
          sectionId: 'audit',
          title: 'Audit',
          description: 'Inspect tamper-evident security and administrative events.'
        },
        loadComponent: () =>
          import('./identity/audit/audit-list/audit-list.component').then(
            (c) => c.AuditListComponent
          )
      },
      {
        path: 'system',
        // #54: `system:manage` is platform-scoped, so no school-scoped role can open this page.
        canActivate: [portalPermissionGuard(PERMISSION_MENU_MAP['system'])],
        data: {
          sectionId: 'system',
          title: 'Servers & Database',
          description: 'Live state of the API and the MySQL server, with platform statistics.'
        },
        loadComponent: () =>
          import('./system/system-status/system-status.component').then(
            (c) => c.SystemStatusComponent
          )
      },
      {
        path: 'forbidden',
        loadComponent: () =>
          import('./identity/components/not-allowed/not-allowed.component').then(
            (c) => c.NotAllowedComponent
          )
      }
    ]
  },
  {
    path: '',
    component: GuestLayoutComponent,
    children: [
      {
        path: 'login',
        loadComponent: () =>
          import('./demo/pages/authentication/auth-login/auth-login.component').then(
            (c) => c.AuthLoginComponent
          )
      },
      {
        path: 'register',
        loadComponent: () =>
          import('./demo/pages/authentication/auth-register/auth-register.component').then(
            (c) => c.AuthRegisterComponent
          )
      },
      {
        path: 'set-first-password',
        loadComponent: () =>
          import('./demo/pages/authentication/set-first-password/set-first-password.component').then(
            (c) => c.SetFirstPasswordComponent
          )
      },
      {
        path: 'set-first-password/:token',
        loadComponent: () =>
          import('./demo/pages/authentication/set-first-password/set-first-password.component').then(
            (c) => c.SetFirstPasswordComponent
          )
      }
    ]
  }
];

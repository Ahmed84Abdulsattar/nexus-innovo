import { Link, useSearchParams } from 'react-router';
import { PageLayout } from '../../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { PageHeading, Tabs, TabsContent, TabsList, TabsTrigger } from '../../../components/ui';
import { GroupMappingsTab } from './GroupMappingsTab';
import { ProjectAccessTab } from './ProjectAccessTab';
import { UsersTab } from './UsersTab';

const TABS = ['users', 'groups', 'projects'] as const;
type TabValue = (typeof TABS)[number];

/**
 * Users and roles (S3-07, docs/10 admin rows): who can sign in with which role, which Entra groups
 * give which role, and which projects a user or group sees. The tab is in the URL (`?tab=`), so a
 * link reproduces the view. Everything shown is what the API returns.
 */
export function UsersAdminPage() {
  const sections = visible(useAccess(), ADMIN_DESTINATIONS);
  const [params, setParams] = useSearchParams();
  const raw = params.get('tab');
  const tab: TabValue = TABS.find((t) => t === raw) ?? 'users';
  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={item.to === '/admin/users' ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface aria-[current=page]:bg-selected"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      }
    >
      <PageHeading
        eyebrow="Administration"
        title="Users and roles"
        description="Who can sign in, which Entra groups give which role, and which projects each user or group sees."
      />
      <Tabs
        className="mt-4"
        value={tab}
        onValueChange={(value) =>
          setParams(value === 'users' ? {} : { tab: value }, { replace: true })
        }
      >
        <TabsList aria-label="Users and roles sections">
          <TabsTrigger value="users">Users</TabsTrigger>
          <TabsTrigger value="groups">Group mappings</TabsTrigger>
          <TabsTrigger value="projects">Project access</TabsTrigger>
        </TabsList>
        <TabsContent value="users">
          <UsersTab />
        </TabsContent>
        <TabsContent value="groups">
          <GroupMappingsTab />
        </TabsContent>
        <TabsContent value="projects">
          <ProjectAccessTab />
        </TabsContent>
      </Tabs>
    </PageLayout>
  );
}

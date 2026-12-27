'use client';

import { Suspense, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { Archive, ArchiveRestore, Plus, Search } from 'lucide-react';
import { toast } from 'sonner';

const GROUPS_PER_PAGE = 12;

export default function GroupsPage() {
  return (
    <Suspense>
      <GroupsContent />
    </Suspense>
  );
}

function GroupsContent() {
  const t = useTranslations('groups');
  const searchParams = useSearchParams();
  const [showArchived, setShowArchived] = useState(searchParams.get('archived') === '1');
  const [search, setSearch] = useState('');
  const [showAll, setShowAll] = useState(false);

  const groups = trpc.groups.list.useQuery();
  // Loaded even while they're hidden: someone whose groups are all archived has to be told
  // about them, and given a way to them (#421)
  const archivedGroups = trpc.groups.listArchived.useQuery();
  // The acting user, not the session's: an admin impersonating someone acts as them
  const profile = trpc.auth.getProfile.useQuery();
  const unarchive = trpc.groups.unarchive.useMutation({
    onSuccess: () => {
      groups.refetch();
      archivedGroups.refetch();
    },
    onError: (err) => toast.error(err.message),
  });

  const activeList = showArchived ? archivedGroups.data : groups.data;
  const archivedCount = archivedGroups.data?.length ?? 0;
  const hasActiveGroups = (groups.data?.length ?? 0) > 0;
  // With no active groups, what to say depends on whether there are archived ones
  const isLoading = showArchived
    ? archivedGroups.isLoading
    : groups.isLoading || (!hasActiveGroups && archivedGroups.isLoading);
  const hasGroups = hasActiveGroups || archivedCount > 0;

  // groups.unarchive refuses plain members (#368)
  const canUnarchive = (group: { members: { role: string; user: { id: string } }[] }) => {
    const role = group.members.find((m) => m.user.id === profile.data?.id)?.role;
    return role === 'OWNER' || role === 'ADMIN';
  };

  const filteredGroups = activeList?.filter((group) => group.name.toLowerCase().includes(search.toLowerCase()));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">{t('title')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('list.subtitle')}</p>
        </div>
        <Button nativeButton={false} render={<Link href="/groups/new" />}>
          <Plus className="mr-2 h-4 w-4" />
          {t('list.newGroup')}
        </Button>
      </div>

      {hasGroups && (
        <div className="flex items-center gap-3">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder={t('list.searchPlaceholder')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9"
            />
          </div>
          <Button
            variant={showArchived ? 'default' : 'outline'}
            size="sm"
            onClick={() => {
              setShowArchived(!showArchived);
              setShowAll(false);
            }}
            className="shrink-0"
          >
            <Archive className="mr-2 h-4 w-4" />
            {t('list.archived')}
          </Button>
        </div>
      )}

      {isLoading && <LoadingSpinner />}

      {!isLoading && activeList?.length === 0 && !search && (
        <Card>
          <CardContent className="py-12 text-center">
            {showArchived ? (
              <p className="text-muted-foreground">{t('list.noArchived')}</p>
            ) : archivedCount > 0 ? (
              <>
                <p className="text-muted-foreground">{t('list.noActiveGroups')}</p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {t('list.archivedCount', { count: archivedCount })}
                </p>
                <Button variant="outline" className="mt-4" onClick={() => setShowArchived(true)}>
                  <Archive className="mr-2 h-4 w-4" />
                  {t('list.showArchived')}
                </Button>
              </>
            ) : (
              <>
                <p className="text-muted-foreground">{t('list.noGroups')}</p>
                <p className="mt-1 text-sm text-muted-foreground">{t('list.noGroupsDescription')}</p>
                <Button nativeButton={false} className="mt-4" render={<Link href="/groups/new" />}>
                  <Plus className="mr-2 h-4 w-4" />
                  {t('list.createFirst')}
                </Button>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {hasGroups && filteredGroups?.length === 0 && search && (
        <p className="text-center text-muted-foreground">{t('list.noSearchResults')}</p>
      )}

      <div className="grid gap-4 grid-cols-[repeat(auto-fit,minmax(280px,1fr))]">
        {(search || showAll ? filteredGroups : filteredGroups?.slice(0, GROUPS_PER_PAGE))?.map((group) => (
          <Link key={group.id} href={`/groups/${group.id}`}>
            <Card
              className={`border-l-[3px] transition-all duration-200 hover:-translate-y-px hover:shadow-md ${
                showArchived
                  ? 'border-l-muted-foreground/40 border-dashed opacity-75'
                  : 'border-l-primary/60 hover:border-l-primary'
              }`}
            >
              <CardHeader className="pb-2">
                <CardTitle className="flex items-center gap-2.5 text-base">
                  <span className="text-2xl leading-none">{group.emoji}</span>
                  <span className="flex-1 truncate">{group.name}</span>
                  {showArchived && (
                    <Badge variant="outline" className="text-[10px] shrink-0">
                      <Archive className="mr-1 h-3 w-3" />
                      {t('list.archivedBadge')}
                    </Badge>
                  )}
                </CardTitle>
              </CardHeader>
              <CardContent>
                {group.description && (
                  <p className="mb-1.5 truncate text-sm text-muted-foreground">{group.description}</p>
                )}
                <div className="flex items-center justify-between">
                  <p className="text-sm text-muted-foreground">
                    {t('list.memberCount', { count: group.members.length })}
                    {' · '}
                    {t('list.expenseCount', { count: group._count.expenses })}
                  </p>
                  {showArchived && canUnarchive(group) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 text-xs"
                      onClick={(e) => {
                        e.preventDefault();
                        unarchive.mutate({ groupId: group.id });
                      }}
                      disabled={unarchive.isPending}
                    >
                      <ArchiveRestore className="mr-1 h-3 w-3" />
                      {t('list.unarchive')}
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>

      {!search && !showAll && (filteredGroups?.length ?? 0) > GROUPS_PER_PAGE && (
        <div className="text-center">
          <Button variant="outline" size="sm" onClick={() => setShowAll(true)}>
            {t('list.showAll', { count: filteredGroups?.length ?? 0 })}
          </Button>
        </div>
      )}
    </div>
  );
}

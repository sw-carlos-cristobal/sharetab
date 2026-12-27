'use client';

import { Suspense, use, useState, useEffect } from 'react';
import { useSearchParams } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Link, useRouter } from '@/i18n/navigation';
import { trpc } from '@/lib/trpc';
import { localeHeaders } from '@/lib/locale-header';
import { isOverUploadLimit } from '@/lib/upload-size';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ArrowLeft, Loader2, Camera, RefreshCw, Users } from 'lucide-react';
import { useSession } from 'next-auth/react';
import { useIsMutating } from '@tanstack/react-query';
import { getMutationKey } from '@trpc/react-query';
import { toast } from 'sonner';
import { ItemAssignment } from '@/components/receipts/item-assignment';
import { DEFAULT_CURRENCY } from '@/lib/currencies';
import { ArchivedGroupNotice } from '@/components/groups/archived-group-notice';
import { loadingMessageKeys, randomLoadingMessageIndex } from '@/lib/loading-messages';
import { canStoreClaimIdentity, setStoredClaimIdentity } from '@/lib/guest-session';

type Step = 'upload' | 'processing' | 'assign' | 'error';

export default function ScanReceiptPage({ params }: { params: Promise<{ groupId: string }> }) {
  return (
    <Suspense>
      <ScanReceiptContent params={params} />
    </Suspense>
  );
}

function ScanReceiptContent({ params }: { params: Promise<{ groupId: string }> }) {
  const { groupId } = use(params);
  const router = useRouter();
  const searchParams = useSearchParams();
  const t = useTranslations('expenses.scan');
  const tc = useTranslations('common');
  const { data: authSession } = useSession();
  const resumeReceiptId = searchParams.get('receiptId');
  const group = trpc.groups.get.useQuery({ groupId });

  const [step, setStep] = useState<Step>(resumeReceiptId ? 'assign' : 'upload');
  const [receiptId, setReceiptId] = useState<string | null>(resumeReceiptId);
  const [errorMessage, setErrorMessage] = useState('');
  const [uploading, setUploading] = useState(false);
  const [loadingMsgIdx, setLoadingMsgIdx] = useState(0);
  const [correctionHint, setCorrectionHint] = useState('');
  const [showRescan, setShowRescan] = useState(false);

  // Each scan starts its loading messages at a random one
  function startProcessing() {
    setLoadingMsgIdx(randomLoadingMessageIndex());
    setStep('processing');
  }

  // Rotate loading messages while processing
  useEffect(() => {
    if (step !== 'processing') return;
    const interval = setInterval(() => {
      setLoadingMsgIdx((i) => (i + 1) % loadingMessageKeys.length);
    }, 5000);
    return () => clearInterval(interval);
  }, [step]);

  const uploadStatus = trpc.guest.getUploadStatus.useQuery();
  const processReceipt = trpc.receipts.processReceipt.useMutation({
    onSuccess: () => setStep('assign'),
    onError: (err) => {
      setErrorMessage(err.message);
      setStep('error');
    },
  });

  const shareForClaiming = trpc.guest.createClaimSession.useMutation();
  // A currency change on the receipt page stays pending until the receipt has reloaded; a Share Link
  // made before then would copy the old currency into the claim session (#361)
  const savingCurrency = useIsMutating({ mutationKey: getMutationKey(trpc.receipts.setCurrency) }) > 0;
  const receiptData = trpc.receipts.getReceiptItems.useQuery(
    { receiptId: receiptId! },
    { enabled: step === 'assign' && !!receiptId },
  );

  async function handleShareForClaiming() {
    if (!receiptId || !receiptData.data) return;
    const { receipt, items } = receiptData.data;
    const extracted = receipt.extractedData;
    if (!extracted) return;

    const currentMembers = members.filter((m) => m.name);
    if (currentMembers.length < 1) return;

    const myId = authSession?.user?.id;
    const myMember = myId ? currentMembers.find((m) => m.id === myId) : undefined;
    const myName = myMember?.name ?? authSession?.user?.name ?? currentMembers[0]?.name ?? 'Unknown';

    try {
      const result = await shareForClaiming.mutateAsync({
        receiptId,
        receiptData: {
          merchantName: extracted.merchantName,
          date: extracted.date,
          subtotal: extracted.subtotal,
          tax: extracted.tax,
          tip: extracted.tip ?? 0,
          total: extracted.total ?? extracted.subtotal + extracted.tax + (extracted.tip ?? 0),
          currency: extracted.currency,
        },
        items: items.map((i) => ({
          name: i.name,
          quantity: i.quantity,
          unitPrice: i.unitPrice,
          totalPrice: i.totalPrice,
        })),
        creatorName: myName,
        paidByName: myName,
        // Without storage the creator joins by name on the claim page, as before
        joinCreator: canStoreClaimIdentity(),
      });
      if (result.creator) {
        setStoredClaimIdentity(result.shareToken, {
          name: result.creator.name,
          personToken: result.creator.personToken,
        });
      }
      router.push(`/split/${result.shareToken}/claim`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('createSessionFailed'));
    }
  }

  async function handleFileUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploading(true);
    setErrorMessage('');
    // The error step offers to scan this receipt again, which mustn't be an earlier upload's
    setReceiptId(null);

    // Wait for the limit when it hasn't loaded yet; if it can't be had, the server still checks
    const maxSizeMb = (uploadStatus.data ?? (await uploadStatus.refetch()).data)?.maxSizeMb;
    if (isOverUploadLimit(file, maxSizeMb)) {
      setUploading(false);
      setErrorMessage(tc('upload.fileTooLarge', { max: maxSizeMb }));
      setStep('error');
      return;
    }

    try {
      const formData = new FormData();
      formData.append('file', file);

      const res = await fetch('/api/upload', {
        method: 'POST',
        body: formData,
        headers: localeHeaders(),
      });

      if (!res.ok) {
        let message = t('uploadFailed');
        try {
          const data = await res.json();
          message = data.error ?? message;
        } catch {}
        throw new Error(message);
      }

      const data = await res.json();
      setReceiptId(data.receiptId);
      startProcessing();
      setUploading(false);

      // Start AI processing with groupId
      processReceipt.mutate({ receiptId: data.receiptId, groupId });
    } catch (err) {
      setUploading(false);
      setErrorMessage(err instanceof Error ? err.message : t('uploadFailed'));
      setStep('error');
    }
  }

  function handleExpenseCreated() {
    router.push(`/groups/${groupId}`);
  }

  const members =
    group.data?.members.map((m) => ({
      id: m.user.id,
      name: m.user.placeholderName ?? m.user.name ?? m.user.email,
    })) ?? [];

  // Loading state for group data (Finding #22)
  if (group.isLoading) {
    return (
      <div className="mx-auto max-w-lg flex flex-col items-center gap-4 py-20">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
        <p className="text-muted-foreground">{t('loadingGroup')}</p>
      </div>
    );
  }

  // Error state for group data (Finding #22)
  if (group.error) {
    return (
      <div className="mx-auto max-w-lg space-y-6">
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            aria-label={tc('actions.back')}
            nativeButton={false}
            render={<Link href={`/groups/${groupId}`} />}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <h1 className="text-2xl font-bold">{t('title')}</h1>
        </div>
        <Card className="border-destructive/50">
          <CardContent className="py-6">
            <p className="text-destructive">{t('groupLoadError')}</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  // An archived group refuses new expenses, including finishing a saved receipt
  if (group.data?.archivedAt) return <ArchivedGroupNotice groupId={groupId} />;

  return (
    <div className="mx-auto max-w-lg space-y-6">
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          aria-label={tc('actions.back')}
          nativeButton={false}
          render={<Link href={`/groups/${groupId}`} />}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h1 className="text-2xl font-bold">{t('title')}</h1>
      </div>

      {step === 'upload' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Camera className="h-5 w-5" />
              {t('upload')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">{t('uploadDescription')}</p>

            <div className="space-y-2">
              <Label htmlFor="receipt">{t('receiptImage')}</Label>
              <Input
                id="receipt"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/heic"
                onChange={handleFileUpload}
                disabled={uploading}
                className="cursor-pointer"
                data-testid="scan-file-input"
              />
            </div>

            {uploading && (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />
                {t('uploading')}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {step === 'processing' && (
        <Card data-testid="scan-processing">
          <CardContent className="flex flex-col items-center gap-4 py-12">
            <Loader2 className="h-8 w-8 animate-spin text-primary" />
            <div className="text-center space-y-2">
              <p className="font-medium">{t('processing')}</p>
              <p className="text-sm text-muted-foreground">
                {tc(loadingMessageKeys[loadingMsgIdx] ?? loadingMessageKeys[0])}
              </p>
            </div>
          </CardContent>
        </Card>
      )}

      {step === 'assign' && receiptId && (
        <>
          <ItemAssignment
            key={receiptId}
            groupId={groupId}
            groupCurrency={group.data?.currency ?? DEFAULT_CURRENCY}
            receiptId={receiptId}
            members={members}
            onComplete={handleExpenseCreated}
            onSaveForLater={() => router.push(`/groups/${groupId}`)}
          />
          <div className="flex items-center gap-2 text-muted-foreground">
            <div className="flex-1 h-px bg-border" />
            <span className="text-xs">{t('or')}</span>
            <div className="flex-1 h-px bg-border" />
          </div>
          <Button
            variant="outline"
            className="w-full"
            onClick={handleShareForClaiming}
            disabled={
              shareForClaiming.isPending ||
              savingCurrency ||
              !authSession?.user?.id ||
              !receiptData.data?.receipt?.extractedData ||
              !receiptData.data?.items?.length ||
              members.length < 1
            }
            data-testid="group-share-claiming-btn"
          >
            <Users className="mr-2 h-4 w-4" />
            {shareForClaiming.isPending ? t('creatingSession') : t('shareForClaiming')}
          </Button>
          <div className="space-y-2">
            {!showRescan ? (
              <Button variant="outline" onClick={() => setShowRescan(true)} data-testid="scan-rescan-btn">
                <RefreshCw className="mr-2 h-4 w-4" />
                {t('rescanCorrections')}
              </Button>
            ) : (
              <Card>
                <CardContent className="space-y-3 pt-4">
                  <p className="text-sm text-muted-foreground">{t('rescanDescription')}</p>
                  <textarea
                    placeholder={t('rescanPlaceholder')}
                    value={correctionHint}
                    onChange={(e) => setCorrectionHint(e.target.value)}
                    rows={3}
                    className="flex w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  />
                  <div className="flex gap-2">
                    <Button
                      className="flex-1"
                      onClick={() => {
                        if (!correctionHint.trim()) return;
                        startProcessing();
                        setShowRescan(false);
                        processReceipt.mutate({ receiptId, groupId, correctionHint: correctionHint.trim() });
                      }}
                      disabled={!correctionHint.trim()}
                    >
                      <RefreshCw className="mr-2 h-4 w-4" />
                      {t('rescan')}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => {
                        setShowRescan(false);
                        setCorrectionHint('');
                      }}
                    >
                      {t('cancel')}
                    </Button>
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </>
      )}

      {step === 'error' && (
        <Card className="border-destructive/50">
          <CardContent className="space-y-4 py-6">
            <div className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{errorMessage}</div>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setStep('upload')}>
                {t('retry')}
              </Button>
              {receiptId && (
                <Button
                  onClick={() => {
                    startProcessing();
                    processReceipt.mutate({ receiptId, groupId });
                  }}
                >
                  {t('retryProcessing')}
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

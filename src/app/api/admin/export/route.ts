import { auth } from '@/server/auth';
import { db } from '@/server/db';
import { isAdmin } from '@/server/lib/admin-email';
import { logAdminAction } from '@/server/trpc/routers/admin';

export async function GET() {
  // Auth check: admin only
  const session = await auth();

  if (!session?.user?.id || !(await isAdmin(db, { id: session.user.id, email: session.user.email }))) {
    return new Response('Forbidden', { status: 403 });
  }

  try {
    // Fetch all data in parallel. route.test.ts lists what's left out on purpose, and fails on a
    // model or field that is neither exported nor listed there
    const [
      users,
      groups,
      groupMembers,
      groupInvites,
      expenses,
      expenseShares,
      settlements,
      receipts,
      receiptItems,
      receiptItemAssignments,
      activityLogs,
      guestSplits,
      systemSettings,
      systemInvites,
      adminAuditLogs,
    ] = await Promise.all([
      db.user.findMany({
        select: {
          id: true,
          name: true,
          email: true,
          emailVerified: true,
          passwordChangedAt: true,
          image: true,
          defaultCurrency: true,
          locale: true,
          venmoUsername: true,
          isPlaceholder: true,
          placeholderName: true,
          createdByUserId: true,
          suspendedAt: true,
          createdAt: true,
          updatedAt: true,
          // Explicitly exclude passwordHash
        },
      }),
      db.group.findMany(),
      db.groupMember.findMany(),
      db.groupInvite.findMany(),
      db.expense.findMany(),
      db.expenseShare.findMany(),
      db.settlement.findMany(),
      db.receipt.findMany({
        select: {
          id: true,
          imagePath: true,
          originalName: true,
          mimeType: true,
          fileSize: true,
          status: true,
          aiProvider: true,
          extractedData: true,
          groupId: true,
          savedById: true,
          paidById: true,
          title: true,
          tipOverride: true,
          uploadedById: true,
          isGuest: true,
          createdAt: true,
          updatedAt: true,
          // Exclude rawResponse (can be very large)
        },
      }),
      db.receiptItem.findMany(),
      db.receiptItemAssignment.findMany(),
      db.activityLog.findMany(),
      db.guestSplit.findMany(),
      db.systemSetting.findMany(),
      db.systemInvite.findMany(),
      db.adminAuditLog.findMany(),
    ]);

    const exportData = {
      exportedAt: new Date().toISOString(),
      exportedBy: session.user.email,
      version: '1.0',
      data: {
        users,
        groups,
        groupMembers,
        groupInvites,
        expenses,
        expenseShares,
        settlements,
        receipts,
        receiptItems,
        receiptItemAssignments,
        activityLogs,
        guestSplits,
        systemSettings,
        systemInvites,
        adminAuditLogs,
      },
    };

    // Log the export action
    await logAdminAction(db, session.user.id, 'EXPORT_CREATED', null, {
      tableCount: Object.keys(exportData.data).length,
    });

    const json = JSON.stringify(exportData, null, 2);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

    return new Response(json, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Disposition': `attachment; filename="sharetab-export-${timestamp}.json"`,
      },
    });
  } catch (error) {
    console.error('Export failed:', error);
    return new Response('Internal Server Error', { status: 500 });
  }
}

-- A ticket type the organizer took off sale for good (it can't be deleted once
-- it has orders). Additive: every existing ticket type keeps selling.
-- AlterTable
ALTER TABLE "TicketType" ADD COLUMN "removedFromSaleAt" TIMESTAMP(3);

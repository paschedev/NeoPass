-- Arrepentimiento de una compra desde Mis entradas (FEAT-40 E4): una fila por
-- orden con el código que recibe el comprador, el monto a devolver y cuándo
-- Mercado Pago avisó la devolución. Solo agrega una tabla vacía: no toca datos
-- existentes.

-- CreateTable
CREATE TABLE "PurchaseWithdrawal" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "amount" DECIMAL(10,2) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "refundedAt" TIMESTAMP(3),
    "orderId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,

    CONSTRAINT "PurchaseWithdrawal_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PurchaseWithdrawal_amount_range" CHECK ("amount" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseWithdrawal_code_key" ON "PurchaseWithdrawal"("code");

-- CreateIndex
CREATE UNIQUE INDEX "PurchaseWithdrawal_orderId_key" ON "PurchaseWithdrawal"("orderId");

-- CreateIndex
CREATE INDEX "PurchaseWithdrawal_userId_idx" ON "PurchaseWithdrawal"("userId");

-- AddForeignKey
ALTER TABLE "PurchaseWithdrawal" ADD CONSTRAINT "PurchaseWithdrawal_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PurchaseWithdrawal" ADD CONSTRAINT "PurchaseWithdrawal_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

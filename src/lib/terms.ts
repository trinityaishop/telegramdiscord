// Terms and refund policy, written from what the system actually does so the page never
// promises something the code cannot honor. Edit here; the page and the bot both read it.

export interface TermsSection { title: string; body: string }
export interface TermsDoc { heading: string; updated: string; sections: TermsSection[] }

export const TERMS: Record<"en" | "es", TermsDoc> = {
  en: {
    heading: "Terms & refund policy",
    updated: "Last updated: December 2026",
    sections: [
      { title: "What we sell", body: "Digital goods: license keys, courses and files. They are delivered automatically in this chat (or by direct message on Discord) after payment." },
      { title: "Payment", body: "You can pay from your balance, with crypto (USDT or BTC), or with Telegram Stars. Prices are in US dollars; the Stars price is converted at our current rate and shown before you pay. Crypto payments must be sent in the exact amount and network shown on the invoice." },
      { title: "Your balance", body: "Top-ups are added to your balance and can be spent on any product. Balance is for use in the shop and is not paid out in cash." },
      { title: "Delivery", body: "Most orders arrive within seconds. Some products are pre-orders or are prepared by hand and can take longer; the product page says so before you pay. If an order cannot be delivered, it is refunded to your balance automatically." },
      { title: "Refunds", body: "If we cannot deliver an order, you are refunded to your balance. If a delivered key or file does not work, contact support with your order details. After we review it, we replace it or refund the price to your balance, and the original key is voided. Refunds are made to your balance, not to the original payment method." },
      { title: "Your responsibilities", body: "Use products lawfully and under the terms of the software or course you receive. Do not share or resell keys unless the product says you may. Accounts used for abuse or fraud may be suspended." },
      { title: "Support", body: "Send /support and your message in the bot. We answer in the same chat." },
    ],
  },
  es: {
    heading: "Términos y política de reembolso",
    updated: "Última actualización: diciembre de 2026",
    sections: [
      { title: "Qué vendemos", body: "Productos digitales: licencias, cursos y archivos. Se entregan automáticamente en este chat (o por mensaje directo en Discord) después del pago." },
      { title: "Pago", body: "Puedes pagar con tu saldo, con cripto (USDT o BTC) o con Telegram Stars. Los precios están en dólares; el precio en Stars se convierte a nuestra tasa actual y se muestra antes de pagar. Los pagos en cripto deben enviarse por el monto y la red exactos de la factura." },
      { title: "Tu saldo", body: "Las recargas se suman a tu saldo y se pueden gastar en cualquier producto. El saldo es para usar en la tienda y no se paga en efectivo." },
      { title: "Entrega", body: "La mayoría de los pedidos llega en segundos. Algunos productos son pedidos anticipados o se preparan a mano y pueden tardar más; la página del producto lo indica antes de pagar. Si un pedido no se puede entregar, se reembolsa automáticamente a tu saldo." },
      { title: "Reembolsos", body: "Si no podemos entregar un pedido, te reembolsamos a tu saldo. Si una clave o archivo entregado no funciona, escribe a soporte con los datos del pedido. Tras revisarlo, lo reemplazamos o reembolsamos el precio a tu saldo, y la clave original queda anulada. Los reembolsos se hacen a tu saldo, no al medio de pago original." },
      { title: "Tus responsabilidades", body: "Usa los productos de forma legal y según los términos del software o curso que recibas. No compartas ni revendas claves salvo que el producto lo permita. Las cuentas usadas para abuso o fraude pueden suspenderse." },
      { title: "Soporte", body: "Envía /support y tu mensaje en el bot. Respondemos en el mismo chat." },
    ],
  },
};

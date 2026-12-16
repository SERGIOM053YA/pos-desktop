import { IPC, type IpcChannel } from '@shared/ipc'

/**
 * Bloque 4C: qué puede hacer cada canal IPC cuando la licencia está en modo solo lectura (prueba vencida,
 * licencia vencida tras la gracia o reloj alterado). Se aplica en el Main Process (handler.ts), antes de
 * llegar a cualquier servicio: la interfaz no puede saltárselo llamando al canal directamente.
 *
 * - always: sesión, asistente inicial y licencia (para poder renovar al instante).
 * - read: consultas, reportes, auditoría, exportaciones, reimpresión, respaldos y nube. Nunca crean
 *   operaciones de venta, caja, catálogo, inventario ni usuarios.
 * - write: escrituras operativas; se rechazan con LICENSE_READ_ONLY.
 *
 * Decisiones deliberadas (no son descuidos):
 * - cash:close es 'read': cerrar el turno solo cuadra lo ya vendido; impedirlo dejaría el efectivo sin
 *   corte justo cuando la licencia vence a media jornada. No crea ventas.
 * - backups:restore y cloud:* son 'read': proteger y recuperar los datos del cliente nunca debe depender
 *   de la licencia. Restaurar no evade la licencia: el estado vive también en la copia de userData y la
 *   actividad registrada (ver license.service.ts).
 * - license:activate es 'always' pero exige settings.manage dentro del servicio.
 *
 * El tipo `Record<IpcChannel, …>` obliga a clasificar todo canal nuevo al compilar, y un canal que no
 * aparezca aquí se trata como escritura (falla cerrado).
 */
export type LicensePolicy = 'always' | 'read' | 'write'

export const CHANNEL_LICENSE_POLICY: Record<IpcChannel, LicensePolicy> = {
  [IPC.setup.status]: 'always',
  [IPC.setup.create]: 'always',
  [IPC.auth.login]: 'always',
  [IPC.auth.logout]: 'always',
  [IPC.auth.session]: 'always',
  [IPC.auth.ping]: 'always',
  [IPC.auth.changePassword]: 'always',
  [IPC.auth.recover]: 'always',
  [IPC.license.status]: 'always',
  [IPC.license.activate]: 'always',

  [IPC.users.list]: 'read',
  [IPC.users.create]: 'write',
  [IPC.users.update]: 'write',
  [IPC.users.setActive]: 'write',
  [IPC.users.resetPassword]: 'write',
  [IPC.users.unlock]: 'write',
  [IPC.roles.list]: 'read',
  [IPC.roles.permissions]: 'read',
  [IPC.roles.setPermissions]: 'write',

  [IPC.catalog.units]: 'read',
  [IPC.catalog.categories]: 'read',
  [IPC.catalog.createCategory]: 'write',
  [IPC.catalog.updateCategory]: 'write',
  [IPC.products.search]: 'read',
  [IPC.products.get]: 'read',
  [IPC.products.findByCode]: 'read',
  [IPC.products.create]: 'write',
  [IPC.products.update]: 'write',
  [IPC.products.setActive]: 'write',
  [IPC.products.addBarcode]: 'write',
  [IPC.products.generateBarcode]: 'write',
  [IPC.products.removeBarcode]: 'write',
  [IPC.products.setPrimaryBarcode]: 'write',
  [IPC.products.pickImage]: 'write',
  [IPC.products.removeImage]: 'write',
  [IPC.products.discardImage]: 'write',
  [IPC.products.exportExcel]: 'read',

  [IPC.inventory.batches]: 'read',
  [IPC.inventory.receive]: 'write',
  [IPC.inventory.adjust]: 'write',
  [IPC.inventory.alerts]: 'read',
  [IPC.inventory.movements]: 'read',
  [IPC.inventory.receipts]: 'read',
  [IPC.inventory.lowStock]: 'read',
  [IPC.settings.get]: 'read',
  [IPC.settings.update]: 'write',

  [IPC.cash.current]: 'read',
  [IPC.cash.open]: 'write',
  [IPC.cash.movement]: 'write',
  [IPC.cash.summary]: 'read',
  // Cerrar (cortar) una caja ya abierta no crea operaciones nuevas: se permite para cuadrar el efectivo
  // del turno aunque la licencia venza a media jornada.
  [IPC.cash.close]: 'read',
  [IPC.cash.list]: 'read',

  [IPC.sales.complete]: 'write',
  [IPC.sales.hold]: 'write',
  [IPC.sales.held]: 'read',
  [IPC.sales.discardHeld]: 'write',
  [IPC.sales.get]: 'read',
  [IPC.sales.list]: 'read',
  [IPC.sales.collectBalance]: 'write',
  [IPC.sales.findByFolio]: 'read',
  [IPC.sales.cancel]: 'write',
  [IPC.sales.refund]: 'write',
  [IPC.sales.refunds]: 'read',
  [IPC.payments.pending]: 'read',
  [IPC.payments.verify]: 'write',
  [IPC.tickets.preview]: 'read',
  [IPC.tickets.print]: 'read',
  [IPC.tickets.printers]: 'read',

  [IPC.backups.status]: 'read',
  [IPC.backups.list]: 'read',
  [IPC.backups.create]: 'read',
  [IPC.backups.inspect]: 'read',
  [IPC.backups.pickFile]: 'read',
  [IPC.backups.restore]: 'read',
  [IPC.reports.sales]: 'read',
  [IPC.reports.saveCsv]: 'read',
  // Bloque 4B: consultas y exportación a Excel (solo leen; el archivo se guarda fuera de la base).
  [IPC.reports.salesDetail]: 'read',
  [IPC.reports.inventory]: 'read',
  [IPC.reports.exportExcel]: 'read',
  [IPC.audit.list]: 'read',
  [IPC.audit.filters]: 'read',

  [IPC.cloud.status]: 'read',
  [IPC.cloud.configure]: 'read',
  [IPC.cloud.clear]: 'read',
  [IPC.cloud.test]: 'read',
  [IPC.cloud.upload]: 'read',
  [IPC.cloud.listRemote]: 'read',
  [IPC.cloud.download]: 'read'
}

/** Política de un canal; lo desconocido es escritura. */
export function licensePolicy(channel: string): LicensePolicy {
  return Object.hasOwn(CHANNEL_LICENSE_POLICY, channel) ? CHANNEL_LICENSE_POLICY[channel as IpcChannel] : 'write'
}

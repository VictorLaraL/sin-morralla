-- Un pago también se reconoce por su clave de rastreo SPEI (mismo QR y monto): así un aviso que llega tarde con otro
-- identificador que el pago recuperado de pey no se registra dos veces (src/worker/db.ts, registrarPago).
CREATE INDEX pagos_por_clave ON pagos (clave_rastreo);

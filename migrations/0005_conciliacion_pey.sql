-- Conciliación con pey: pagos recuperados consultando a pey porque su aviso no llegó, y el "libro de pey" simulado
-- para probar el cuadre y la recuperación en local (solo se usa con SIMULACION=1 y sin PEY_API_KEY).
ALTER TABLE pagos ADD COLUMN recuperado INTEGER NOT NULL DEFAULT 0;
CREATE INDEX pagos_por_qr ON pagos (codi_qr_id, fecha_pago);

CREATE TABLE pey_simulado (
  transaction_id TEXT PRIMARY KEY,
  codi_qr_id     TEXT NOT NULL,
  monto_centavos INTEGER NOT NULL,
  concepto       TEXT,
  clave_rastreo  TEXT,
  fecha_seg      INTEGER NOT NULL,
  maquina_id     TEXT
);
CREATE INDEX pey_simulado_por_qr ON pey_simulado (codi_qr_id, fecha_seg);

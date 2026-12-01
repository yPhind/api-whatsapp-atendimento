// Sincronização Firebird -> PostgreSQL (wb_empresas).
//
// A cada ciclo lê todos os clientes do Firebird e faz UPSERT por CNPJ no
// Postgres: insere os novos e atualiza os existentes (licenças, chave,
// limite de NFes e pacotes mudam com o tempo, então não basta copiar os novos).
//
// Uso avulso: node src/services/sync.js

require("dotenv").config();

const Firebird = require("node-firebird");
const { clientes } = require("../config/database");

const firebirdOptions = {
    host: process.env.FB_HOST || "127.0.0.1",
    port: Number(process.env.FB_PORT || 3050),
    database: process.env.FB_DATABASE || "C:\\dados\\BANCO.FDB",
    user: process.env.FB_USER || "SYSDBA",
    password: process.env.FB_PASSWORD || "masterkey",
    lowercase_keys: true, // nomes de coluna voltam em minúsculo
};

// Padrão: 5 minutos. Pode ser alterado com SYNC_INTERVAL_MS no .env.
const INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS || 300_000);

let timer = null;
let rodando = false;

// Clientes com os campos complementares (licenças, chave, limite de notas).
// Se o cliente tiver mais de uma linha complementar, usa a mais recente.
const SQL_CLIENTES = `
    SELECT
        c.ID_CLIENTE,
        c.CNPJ,
        c.RAZAO_SOCIAL,
        c.FANTASIA,
        ccc.PRAZO_CHAVE_LIBERACAO AS CHAVE,
        ccc.MAX_LICENCAS,
        ccc.QUANTIDADE_NOTAS
    FROM CLIENTES c
    LEFT JOIN CLIENTES_CAMPOS_COMPLEMENTARES ccc
      ON ccc.ID_CLIENTE_CAMPO_COMPLEMENTAR = (
           SELECT MAX(x.ID_CLIENTE_CAMPO_COMPLEMENTAR)
             FROM CLIENTES_CAMPOS_COMPLEMENTARES x
            WHERE x.ID_CLIENTE = c.ID_CLIENTE)
`;

// Pacotes contratados por cliente.
const SQL_PACOTES_CLIENTES = `
    SELECT cxpd.ID_CLIENTE, pd.ID_PACOTE_DISPONIVEL, TRIM(pd.NOME_PACOTE_DISPONIVEL) AS NOME
    FROM CLIENTES_X_PACOTES_DISPONIVEIS cxpd
    JOIN PACOTES_DISPONIVEIS pd ON pd.ID_PACOTE_DISPONIVEL = cxpd.ID_PACOTE_DISPONIVEL
    ORDER BY cxpd.ID_CLIENTE, pd.NOME_PACOTE_DISPONIVEL
`;

// O que cada pacote inclui. CAST porque DESCRICAO pode ser BLOB, e o
// node-firebird não lê BLOB depois que a transação da consulta termina.
const SQL_DETALHES_PACOTES = `
    SELECT ID_PACOTE_DISPONIVEL, CAST(DESCRICAO AS VARCHAR(1000)) AS DESCRICAO
    FROM DETALHAMENTOS_PACOTES
    ORDER BY ID_DETALHEMENTO_PACOTE
`;

// Abre uma conexão Firebird, executa uma consulta e fecha.
function firebirdQuery(sql, params = []) {
    return new Promise((resolve, reject) => {
        Firebird.attach(firebirdOptions, (err, db) => {
            if (err) return reject(err);
            db.query(sql, params, (err, rows) => {
                db.detach();
                if (err) return reject(err);
                resolve(rows);
            });
        });
    });
}

function texto(valor) {
    if (valor === null || valor === undefined) return null;
    if (Buffer.isBuffer(valor)) valor = valor.toString("utf8");
    const t = String(valor).trim(); // CHAR do Firebird vem com espaços à direita
    return t === "" ? null : t;
}

function inteiro(valor) {
    const n = Number(texto(valor));
    return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0;
}

// Agrupa em um Map: chave -> lista de valores.
function agrupar(rows, chave, valor) {
    const mapa = new Map();
    for (const row of rows) {
        const k = row[chave];
        if (!mapa.has(k)) mapa.set(k, []);
        mapa.get(k).push(valor(row));
    }
    return mapa;
}

// Monta o texto dos pacotes de um cliente, ex.:
//   Pacote SAT Bronze
//   - Nota Fiscal Paulista.
//   - Relatórios Gerenciais
function detalharPacotes(pacotes, detalhesPorPacote) {
    if (pacotes.length === 0) return null;

    return pacotes
        .map(({ id, nome }) => {
            const itens = detalhesPorPacote.get(id) || [];
            return [nome, ...itens.map((item) => `- ${item}`)].join("\n");
        })
        .join("\n\n");
}

function converter(row, pacotes, detalhesPorPacote) {
    const cnpj = (texto(row.cnpj) || "").replace(/\D/g, "");
    const fantasia = texto(row.fantasia);
    const chave = row.chave === null ? null : inteiro(row.chave);

    return {
        cnpj,
        razao_social: texto(row.razao_social) || fantasia || cnpj,
        nome_fantasia: fantasia,
        chave,
        status: (chave || 0) > 0 ? "Ativa" : "Inativa",
        max_licencas: inteiro(row.max_licencas),
        // QUANTIDADE_NOTAS vem como "NFe|CTe|NFSe" (ex.: "15|00|00"); usa o limite de NF-e.
        quantidade_notas: inteiro((texto(row.quantidade_notas) || "").split("|")[0]),
        pacotes_contratados: pacotes.length,
        detalhamento_pacotes: detalharPacotes(pacotes, detalhesPorPacote),
    };
}

// Executa uma sincronização completa. `db` pode ser o pool ou um client em
// transação (para testes); `limite` restringe quantos clientes são lidos.
async function sincronizar(db = clientes, { limite } = {}) {
    const sqlClientes = limite
        ? SQL_CLIENTES.replace("SELECT", `SELECT FIRST ${Number(limite)}`)
        : SQL_CLIENTES;

    const rows = await firebirdQuery(sqlClientes);
    const pacotesPorCliente = agrupar(
        await firebirdQuery(SQL_PACOTES_CLIENTES),
        "id_cliente",
        (r) => ({ id: r.id_pacote_disponivel, nome: texto(r.nome) })
    );
    const detalhesPorPacote = agrupar(
        (await firebirdQuery(SQL_DETALHES_PACOTES)).filter((r) => texto(r.descricao)),
        "id_pacote_disponivel",
        (r) => texto(r.descricao)
    );

    const resultado = { processados: 0, ignorados: 0, cnpjs: [] };

    for (const row of rows) {
        const pacotes = pacotesPorCliente.get(row.id_cliente) || [];
        const e = converter(row, pacotes, detalhesPorPacote);

        if (e.cnpj.length !== 14) {
            resultado.ignorados++;
            continue;
        }

        await db.query(
            `INSERT INTO public.wb_empresas (
                cnpj, razao_social, nome_fantasia, chave, status,
                max_licencas, quantidade_notas, pacotes_contratados,
                detalhamento_pacotes, ultima_sincronizacao
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
             ON CONFLICT (cnpj) DO UPDATE SET
                razao_social = EXCLUDED.razao_social,
                nome_fantasia = EXCLUDED.nome_fantasia,
                chave = EXCLUDED.chave,
                status = EXCLUDED.status,
                max_licencas = EXCLUDED.max_licencas,
                quantidade_notas = EXCLUDED.quantidade_notas,
                pacotes_contratados = EXCLUDED.pacotes_contratados,
                detalhamento_pacotes = EXCLUDED.detalhamento_pacotes,
                ultima_sincronizacao = NOW(),
                atualizado_em = NOW()`,
            [
                e.cnpj, e.razao_social, e.nome_fantasia, e.chave, e.status,
                e.max_licencas, e.quantidade_notas, e.pacotes_contratados,
                e.detalhamento_pacotes,
            ]
        );
        resultado.processados++;
        resultado.cnpjs.push(e.cnpj);
    }

    return resultado;
}

async function sync() {
    try {
        const { processados, ignorados } = await sincronizar();

        console.log(
            `[SYNC] ${processados} empresa(s) sincronizada(s)` +
            (ignorados ? `, ${ignorados} ignorada(s) por CNPJ inválido.` : ".")
        );
    } catch (err) {
        console.error("[SYNC] Erro na sincronização:", err.message);
    } finally {
        // Agenda a próxima verificação só depois que esta terminou.
        if (rodando) timer = setTimeout(sync, INTERVAL_MS);
    }
}

function iniciarSincronizacao() {
    if (rodando) return;
    rodando = true;
    console.log(`[SYNC] Sincronização iniciada (intervalo: ${INTERVAL_MS / 1000}s).`);
    sync();
}

function pararSincronizacao() {
    rodando = false;
    if (timer) clearTimeout(timer);
    timer = null;
}

module.exports = { iniciarSincronizacao, pararSincronizacao, sincronizar };

// Execução avulsa: node src/services/sync.js
if (require.main === module) {
    iniciarSincronizacao();
}

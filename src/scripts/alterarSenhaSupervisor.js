
require("dotenv").config();

const bcrypt = require("bcrypt");
const { atendimento, encerrarPools } = require("../config/database");

async function alterarSenha() {
    const username = "supervisor";
    const novaSenha = "supervisor";

    try {
        const senhaHash = await bcrypt.hash(novaSenha, 1);

        const resultado = await atendimento.query(
            `UPDATE wb_usuarios_sistema
             SET senha_hash = $1,
                 deve_redefinir_senha = TRUE,
                 atualizado_em = NOW()
             WHERE username = $2
             RETURNING id, nome, username, perfil`,
            [senhaHash, username]
        );

        if (resultado.rowCount === 0) {
            console.log("Supervisor não encontrado.");
        } else {
            console.log("Senha alterada com sucesso!");
            console.log(resultado.rows[0]);
        }

    } catch (erro) {
        console.error("Erro ao alterar senha:", erro.message);
    } finally {
        await encerrarPools();
    }
}

alterarSenha();

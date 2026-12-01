
const express = require("express");
const router = express.Router();

const authMiddleware = require("../middlewares/authMiddleware");
const exigirSupervisor = require("../middlewares/exigirSupervisorMiddleware");
const controller = require("../controllers/permissaoController");

// Consulta das permissões efetivas do próprio usuário.
router.get("/minhas", authMiddleware, controller.listarMinhasPermissoes);

// Demais configurações continuam exclusivas do Supervisor.
router.use(authMiddleware, exigirSupervisor);

// Configuração padrão do perfil Analista.
router.get("/analista", controller.listarPermissoesAnalista);
router.put("/analista", controller.atualizarPermissoesAnalista);

// Configurações individuais.
router.get("/usuarios/:usuarioId", controller.listarPermissoesUsuario);
router.put("/usuarios/:usuarioId", controller.atualizarPermissoesUsuario);

module.exports = router;

import { Router } from "express";
import { PertoController } from "../controllers/perto.controller.js";

const router = Router();

router.get("/academias", PertoController.academias);
router.get("/academias/busca", PertoController.buscarAcademias);

router.get("/personais", PertoController.personais);
router.patch("/personais/:nome", PertoController.moverPersonal);

export default router;

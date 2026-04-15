(function () {
  "use strict";

  const config = window.APP_CONFIG || {};
  const PAYMENT_LABELS = {
    cash: "現場現金",
    bank_transfer: "線上轉帳",
    cod: "宅配貨到付款"
  };
  const STATUS_LABELS = {
    processing: "處理中",
    ready_to_ship: "待出貨",
    shipped: "已出貨",
    completed: "已完成",
    cancelled: "已取消"
  };

  /*
   * ── 入單中 (RESERVATION_NOTE) ────────────────────────────────────────────────
   * "入單中" means "currently being ordered" — a soft-reservation concept.
   *
   * CURRENT (client-side only):
   *   When a product already exists in the local cart, its card shows an
   *   orange "入單中" badge. This is per-device and resets on page reload.
   *   It prevents the same operator from double-adding, and signals to
   *   on-site staff that a piece is spoken for during checkout.
   *
   * FUTURE (server-side soft reservation — not yet implemented):
   *   1. On addToCart(), POST { productId, qty, reservedUntil: now+5min }
   *      to GAS. GAS writes a "reservations" sheet row.
   *   2. renderProductGrid() calls GET /reservations?productId=X to check
   *      active reservations before rendering the badge/disabled state.
   *   3. A GAS time-trigger (every 5 min) clears expired rows.
   *   4. On order submission the reservation is converted to a deduction,
   *      or released on cart clear / page unload (navigator.sendBeacon).
   *   5. The product card receives class "is-reserved" and the button text
   *      becomes "入單中" (disabled) for other operators during TTL.
   * ──────────────────────────────────────────────────────────────────────────── */
  const PRODUCT_STATUS_LABELS = {
    active: "可售",
    inactive: "下架",
    sold_out: "售完"
  };
  const PAGE_ACCESS = {
    pos: ["super_admin", "staff"],
    admin: ["super_admin", "staff"],
    reports: ["super_admin", "staff"],
    dashboard: ["super_admin", "staff", "viewer"]
  };

  document.addEventListener("DOMContentLoaded", init);

  function init() {
    bindLogout();
    ensureDemoSeed();

    const page = document.body.dataset.page;
    if (page !== "login") {
      guardAuth();
    }

    switch (page) {
      case "login":
        setupLoginPage();
        break;
      case "pos":
        setupPosPage();
        break;
      case "admin":
        setupAdminPage();
        break;
      case "dashboard":
        setupDashboardPage();
        break;
      case "reports":
        setupReportsPage();
        break;
      default:
        break;
    }
  }

  function setupLoginPage() {
    const form = document.getElementById("login-form");
    const messageEl = document.getElementById("login-message");
    if (!form) return;

    const currentSession = getSession();
    if (currentSession?.token) {
      window.location.href = getHomePageForRole(currentSession.user?.role);
      return;
    }

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const formData = new FormData(form);
      const loginId = String(formData.get("loginId") || "").trim();
      const password = String(formData.get("password") || "").trim();

      try {
        const response = await login(loginId, password);
        saveSession(response);
        setMessage(messageEl, `登入成功，歡迎 ${response.user.displayName}。`, "success");
        window.setTimeout(() => {
          window.location.href = getHomePageForRole(response.user?.role);
        }, 400);
      } catch (error) {
        setMessage(messageEl, error.message || "登入失敗。", "error");
      }
    });
  }

  async function setupPosPage() {
    const searchEl = document.getElementById("product-search");
    const creatorFilterEl = document.getElementById("creator-filter");
    const statusFilterEl = document.getElementById("product-status-filter");
    const productGrid = document.getElementById("product-grid");
    const cartList = document.getElementById("cart-list");
    const totalEl = document.getElementById("total-amount");
    const mobileCartTotalEl = document.getElementById("mobile-cart-total");
    const cartCountBadgeEl = document.getElementById("cart-count-badge");
    const orderForm = document.getElementById("order-form");
    const messageEl = document.getElementById("order-message");
    const state = { products: [], cart: [] };

    state.products = await fetchProducts();
    renderCreatorFilter();
    renderProductGrid();
    renderCart();

    if (searchEl) {
      searchEl.addEventListener("input", renderProductGrid);
    }
    if (creatorFilterEl) {
      creatorFilterEl.addEventListener("change", renderProductGrid);
    }
    if (statusFilterEl) {
      statusFilterEl.addEventListener("change", renderProductGrid);
    }

    orderForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!state.cart.length) {
        setMessage(messageEl, "請先加入至少一件作品。", "error");
        return;
      }

      const formData = new FormData(orderForm);
      const payload = {
        paymentMethod: String(formData.get("paymentMethod") || "cash"),
        orderStatus: String(formData.get("orderStatus") || "completed"),
        remarks: String(formData.get("remarks") || "").trim(),
        customer: {
          name: String(formData.get("customerName") || "").trim(),
          phone: String(formData.get("customerPhone") || "").trim(),
          address: String(formData.get("customerAddress") || "").trim()
        },
        items: state.cart.map((item) => ({
          productId: item.productId,
          qty: item.qty
        }))
      };

      try {
        const order = await createOrder(payload);
        state.cart = [];
        state.products = await fetchProducts();
        renderCreatorFilter();
        orderForm.reset();
        renderProductGrid();
        renderCart();
        setMessage(messageEl, `訂單 ${order.orderId} 建立完成。`, "success");
      } catch (error) {
        setMessage(messageEl, error.message || "建立訂單失敗。", "error");
      }
    });

    function renderProductGrid() {
      const keyword = String(searchEl?.value || "").trim().toLowerCase();
      const creatorId = String(creatorFilterEl?.value || "").trim();
      const statusFilter = String(statusFilterEl?.value || "active").trim();
      const visibleProducts = state.products
        .filter((product) => {
          const salesStatus = getProductSalesStatus(product);
          if (statusFilter !== "all" && salesStatus !== statusFilter) return false;
          if (statusFilter === "all" && !["active", "inactive", "sold_out"].includes(salesStatus)) return false;
          if (creatorId && product.creatorId !== creatorId) return false;
          if (!keyword) return true;
          return `${product.name}`.toLowerCase().includes(keyword);
        })
        .sort(compareProductsForPos);

      if (!visibleProducts.length) {
        productGrid.innerHTML = '<div class="empty-state">查無符合的作品。</div>';
        return;
      }

      productGrid.innerHTML = visibleProducts.map((product) => {
        const inCart = state.cart.some((item) => item.productId === product.productId);
        const salesStatus = getProductSalesStatus(product);
        const isAvailable = salesStatus === "active";
        return `
          <article class="product-card product-card-compact ${isAvailable ? "" : "is-unavailable"}">
            <div class="stack-sm">
              <div class="product-meta product-meta-compact">
                <strong>${escapeHtml(product.name)}</strong>
                <span class="badge">${escapeHtml(formatPosPrice(product.price))}</span>
              </div>
              <span class="muted small">創作者｜${escapeHtml(product.creatorName || "未指定")}</span>
              <span class="muted small">銷售狀態｜<span class="status-pill status-pill-${escapeHtml(salesStatus)}">${escapeHtml(PRODUCT_STATUS_LABELS[salesStatus] || salesStatus)}</span></span>
              ${inCart ? '<span class="badge badge-in-cart">入單中</span>' : ""}
            </div>
            <button class="button button-primary" type="button" data-add-product="${escapeHtml(product.productId)}" ${isAvailable ? "" : "disabled"}>
              ${isAvailable ? "加入訂單" : PRODUCT_STATUS_LABELS[salesStatus] || "不可售"}
            </button>
          </article>
        `;
      }).join("");

      productGrid.querySelectorAll("[data-add-product]").forEach((button) => {
        button.addEventListener("click", () => {
          addToCart(button.dataset.addProduct);
        });
      });
    }

    function renderCreatorFilter() {
      if (!creatorFilterEl) return;
      const creators = Array.from(new Map(
        state.products
          .filter((product) => product.creatorId && product.creatorName)
          .map((product) => [product.creatorId, { creatorId: product.creatorId, creatorName: product.creatorName }])
      ).values()).sort((a, b) => a.creatorName.localeCompare(b.creatorName, "zh-Hant"));
      const currentValue = creatorFilterEl.value;
      creatorFilterEl.innerHTML = ['<option value="">全部創作者</option>'].concat(creators.map((creator) => (
        `<option value="${escapeHtml(creator.creatorId)}">${escapeHtml(creator.creatorName)}</option>`
      ))).join("");
      if (creators.some((creator) => creator.creatorId === currentValue)) {
        creatorFilterEl.value = currentValue;
      }
    }

    function addToCart(productId) {
      const product = state.products.find((item) => item.productId === productId);
      if (!product || getProductSalesStatus(product) !== "active" || Number(product.stockQty) < 1) return;
      const cartItem = state.cart.find((item) => item.productId === productId);
      if (cartItem) return;
      state.cart.push({
        productId: product.productId,
        name: product.name,
        price: Number(product.price),
        qty: 1
      });

      renderCart();
      renderProductGrid(); // refresh 入單中 badges to reflect cart state
    }

    function removeFromCart(productId) {
      state.cart = state.cart.filter((entry) => entry.productId !== productId);
      renderCart();
      renderProductGrid(); // refresh 入單中 badges to reflect cart state
    }

    function renderCart() {
      const itemCount = state.cart.reduce((sum, item) => sum + item.qty, 0);

      if (!state.cart.length) {
        cartList.innerHTML = "尚未加入作品。";
        cartList.classList.add("empty-state");
        if (cartCountBadgeEl) {
          cartCountBadgeEl.textContent = "尚未加入作品";
        }
      } else {
        cartList.classList.remove("empty-state");
        cartList.innerHTML = state.cart.map((item) => `
          <div class="cart-item">
            <div class="stack-sm cart-item-copy">
              <strong>${escapeHtml(item.name)}</strong>
              <span class="muted small">${formatCurrency(item.price)} / 件</span>
            </div>
            <div class="cart-item-controls">
              <button type="button" class="button button-secondary cart-remove-button" data-remove-cart-product="${escapeHtml(item.productId)}">移除</button>
            </div>
          </div>
        `).join("");

        cartList.querySelectorAll("[data-remove-cart-product]").forEach((button) => {
          button.addEventListener("click", () => {
            removeFromCart(button.dataset.removeCartProduct);
          });
        });

        if (cartCountBadgeEl) {
          cartCountBadgeEl.textContent = `已加入 ${itemCount} 件作品`;
        }
      }

      const subtotal = state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0);
      totalEl.textContent = formatCurrency(subtotal);
      if (mobileCartTotalEl) {
        mobileCartTotalEl.textContent = `${itemCount} 件｜${formatCurrency(subtotal)}`;
      }
    }
  }

  async function setupAdminPage() {
    const tableBody = document.getElementById("admin-product-table");
    const form = document.getElementById("product-form");
    const resetButton = document.getElementById("product-reset");
    const messageEl = document.getElementById("product-message");
    const importFileEl = document.getElementById("import-file");
    const importPreviewEl = document.getElementById("import-preview");
    const importMessageEl = document.getElementById("import-message");
    const importTemplateButton = document.getElementById("import-template-button");
    const importSubmitButton = document.getElementById("import-submit-button");
    const permissionNote = document.getElementById("product-permission-note");
    const creatorSelect = document.getElementById("creator-select");
    const session = getSession();
    const canEditProducts = canManageProducts(session);
    let products = await fetchProducts();
    const creators = await fetchCreators();
    let importRows = [];

    applyAdminCreatorState();

    renderTable();

    resetButton.addEventListener("click", () => {
      form.reset();
      form.elements.productId.value = "";
      form.elements.creatorId.value = "";
      form.elements.status.value = "active";
      form.elements.soldQty.value = "0";
      applyAdminCreatorState();
    });

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (!canEditProducts) {
        setMessage(messageEl, "此帳號不是創作者，無法新增或編輯作品。", "error");
        return;
      }
      const formData = new FormData(form);
      const assignedCreator = resolveCreatorAssignment(session, formData, creators);
      const payload = {
        productId: String(formData.get("productId") || "").trim(),
        creatorId: assignedCreator.creatorId,
        creatorName: assignedCreator.creatorName,
        name: String(formData.get("name") || "").trim(),
        sizeMm: normalizeSizeMmInput(formData.get("sizeMm")),
        price: Number(formData.get("price") || 0),
        stockQty: 1,
        soldQty: Number(formData.get("soldQty") || 0),
        status: String(formData.get("status") || "active"),
        imageRef: String(formData.get("imageRef") || "").trim()
      };

      try {
        const result = await upsertProduct(payload);
        products = await fetchProducts();
        renderTable();
        form.reset();
        form.elements.productId.value = "";
        form.elements.creatorId.value = "";
        form.elements.status.value = "active";
        form.elements.soldQty.value = "0";
        applyAdminCreatorState();
        setMessage(messageEl, result?.name && result.name !== payload.name ? `作品已儲存，名稱已調整為 ${result.name}。` : "作品已儲存。", "success");
      } catch (error) {
        setMessage(messageEl, error.message || "作品儲存失敗。", "error");
      }
    });

    importTemplateButton.addEventListener("click", () => {
      importPreviewEl.innerHTML = `
        <strong>可用欄位：</strong><br>
        創作者 / creator_name、創作者ID / creator_id、作品名稱 / name、作品尺寸 / size_mm、售價 / price、圖片參照 / image_ref、狀態 / status
      `;
    });

    importFileEl.addEventListener("change", async () => {
      setMessage(importMessageEl, "", "");
      const file = importFileEl.files?.[0];
      if (!file) {
        importRows = [];
        importPreviewEl.textContent = "尚未選擇檔案。";
        return;
      }

      try {
        importRows = await parseImportFile(file);
        const sampleNames = importRows.slice(0, 5).map((row) => row.name || "未命名作品").join("、");
        importPreviewEl.innerHTML = `
          <strong>已讀取 ${importRows.length} 筆作品</strong><br>
          ${sampleNames || "未取得作品名稱"}
        `;
      } catch (error) {
        importRows = [];
        importPreviewEl.textContent = "檔案讀取失敗。";
        setMessage(importMessageEl, error.message || "匯入檔案無法解析。", "error");
      }
    });

    importSubmitButton.addEventListener("click", async () => {
      if (!canEditProducts) {
        setMessage(importMessageEl, "此帳號不是創作者，無法匯入作品。", "error");
        return;
      }
      if (!importRows.length) {
        setMessage(importMessageEl, "請先選擇要匯入的 Excel 或 CSV 檔。", "error");
        return;
      }

      try {
        const result = await importWorks(importRows, creators);
        products = await fetchProducts();
        renderTable();
        importRows = [];
        importFileEl.value = "";
        importPreviewEl.innerHTML = `<strong>匯入完成</strong><br>新增 ${result.createdCount || 0} 筆作品。`;
        setMessage(importMessageEl, `已完成匯入 ${result.createdCount || 0} 筆作品。`, "success");
      } catch (error) {
        setMessage(importMessageEl, error.message || "作品匯入失敗。", "error");
      }
    });

    function renderTable() {
      tableBody.innerHTML = [...products].sort(compareProductsForAdmin).map((product) => `
        <tr>
          <td>
            <strong>${escapeHtml(product.name)}</strong><br>
            <span class="muted small">${escapeHtml(product.productId)}</span>
          </td>
          <td>${escapeHtml(product.creatorName || "-")}</td>
          <td>${escapeHtml(product.sizeMm || "-")}</td>
          <td>${formatCurrency(product.price)}</td>
          <td>${Number(product.stockQty || 0)}</td>
          <td>${PRODUCT_STATUS_LABELS[getProductSalesStatus(product)] || product.status}</td>
          <td>${escapeHtml(formatDateTime(product.updatedAt) || "-")}</td>
          <td>
            <div class="actions">
              ${canEditProduct(product) ? `<button class="button button-secondary" type="button" data-edit-product="${escapeHtml(product.productId)}">編輯</button>` : '<span class="muted small">僅可查看</span>'}
            </div>
          </td>
        </tr>
      `).join("");

      tableBody.querySelectorAll("[data-edit-product]").forEach((button) => {
        button.addEventListener("click", () => {
          const product = products.find((item) => item.productId === button.dataset.editProduct);
          if (!product) return;
          form.elements.productId.value = product.productId || "";
          form.elements.creatorId.value = product.creatorId || "";
          form.elements.name.value = product.name || "";
          form.elements.sizeMm.value = product.sizeMm || "";
          form.elements.price.value = Number(product.price || 0);
          form.elements.soldQty.value = Number(product.soldQty || 0);
          form.elements.status.value = getProductSalesStatus(product) || "active";
          form.elements.imageRef.value = product.imageRef || "";
          if (session?.user?.role === "super_admin") {
            creatorSelect.value = product.creatorId || "";
          }
        });
      });
    }

    function canEditProduct(product) {
      return session?.user?.role === "super_admin" || product.creatorId === session?.user?.userId;
    }

    function applyAdminCreatorState() {
      creatorSelect.innerHTML = getCreatorOptions(creators);
      Array.from(form.elements).forEach((field) => {
        field.disabled = false;
      });
      if (session?.user?.role === "super_admin") {
        permissionNote.textContent = "Super admin 可替任一創作者建立或調整作品。";
        creatorSelect.disabled = false;
        importFileEl.disabled = false;
        importSubmitButton.disabled = false;
      } else if (session?.user?.isCreator) {
        permissionNote.textContent = "目前帳號為創作者，新增作品會自動綁定到自己。";
        creatorSelect.value = session.user.userId;
        form.elements.creatorId.value = session.user.userId;
        creatorSelect.disabled = true;
        importFileEl.disabled = false;
        importSubmitButton.disabled = false;
      } else {
        permissionNote.textContent = "目前帳號不是創作者，只能查看作品資料。";
        creatorSelect.disabled = true;
        importFileEl.disabled = true;
        importSubmitButton.disabled = true;
        Array.from(form.elements).forEach((field) => {
          if (field.name !== "productId" && field.name !== "creatorId") {
            field.disabled = true;
          }
        });
      }
    }
  }

  async function setupDashboardPage() {
    const statsEl = document.getElementById("dashboard-stats");
    const tableBody = document.getElementById("dashboard-table");
    const dashboard = await fetchDashboardSummary();

    statsEl.innerHTML = [
      { label: "作品數", value: dashboard.productsCount },
      { label: "創作者數", value: dashboard.creatorsCount || 0 },
      { label: "未售作品", value: dashboard.totalStock },
      { label: "已售數量", value: dashboard.totalSold },
      { label: "今日營收", value: formatCurrency(dashboard.todayRevenue) }
    ].map((stat) => `
      <article class="stat-card">
        <span class="muted">${escapeHtml(stat.label)}</span>
        <strong>${escapeHtml(String(stat.value))}</strong>
      </article>
    `).join("");

    tableBody.innerHTML = dashboard.products.map((product) => `
      <tr>
        <td>${escapeHtml(product.name)}</td>
        <td>${escapeHtml(product.creatorName || "-")}</td>
        <td>${escapeHtml(product.sizeMm || "-")}</td>
        <td>${Number(product.soldQty || 0)}</td>
        <td>${PRODUCT_STATUS_LABELS[getProductSalesStatus(product)] || product.status}</td>
      </tr>
    `).join("");
  }

  async function setupReportsPage() {
    const form = document.getElementById("report-filter-form");
    const closeButton = document.getElementById("close-day-button");
    const messageEl = document.getElementById("report-message");
    const statsEl = document.getElementById("report-stats");
    const tableBody = document.getElementById("report-orders-table");
    const creatorSalesTable = document.getElementById("creator-sales-table");
    const dateField = form.elements.reportDate;
    dateField.value = todayString();

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      await loadReport(dateField.value);
    });

    closeButton.addEventListener("click", async () => {
      try {
        const result = await closeDay(dateField.value);
        setMessage(messageEl, `已完成 ${result.date} 日結。`, "success");
        await loadReport(dateField.value);
      } catch (error) {
        setMessage(messageEl, error.message || "日結失敗。", "error");
      }
    });

    await loadReport(dateField.value);

    async function loadReport(reportDate) {
      try {
        const report = await fetchDailyReport(reportDate);
        statsEl.innerHTML = [
          { label: "訂單數", value: report.totalOrders },
          { label: "總營收", value: formatCurrency(report.totalAmount) },
          { label: "現金", value: formatCurrency(report.cashAmount) },
          { label: "轉帳 / 貨到付款", value: `${formatCurrency(report.transferAmount)} / ${formatCurrency(report.codAmount)}` }
        ].map((stat) => `
          <article class="stat-card">
            <span class="muted">${escapeHtml(stat.label)}</span>
            <strong>${escapeHtml(String(stat.value))}</strong>
          </article>
        `).join("");

        tableBody.innerHTML = report.orders.map((order) => `
          <tr>
            <td>${escapeHtml(order.orderId)}</td>
            <td>${escapeHtml(formatDateTime(order.createdAt))}</td>
            <td>${escapeHtml(order.customerName || "-")}</td>
            <td>${PAYMENT_LABELS[order.paymentMethod] || order.paymentMethod}</td>
            <td>${STATUS_LABELS[order.orderStatus] || order.orderStatus}</td>
            <td>${formatCurrency(order.totalAmount)}</td>
            <td>${order.isClosed ? "已日結" : "未日結"}</td>
          </tr>
        `).join("") || '<tr><td colspan="7" class="muted">此日期尚無訂單。</td></tr>';

        creatorSalesTable.innerHTML = (report.creatorSales || []).map((entry) => `
          <tr>
            <td>${escapeHtml(entry.creatorName || "未指定")}</td>
            <td>${Number(entry.qty || 0)}</td>
            <td>${formatCurrency(entry.amount || 0)}</td>
          </tr>
        `).join("") || '<tr><td colspan="3" class="muted">此日期尚無創作者銷售資料。</td></tr>';

        setMessage(messageEl, report.isClosed ? "該日期已日結並鎖定。" : "可執行日結。", report.isClosed ? "success" : "");
      } catch (error) {
        setMessage(messageEl, error.message || "讀取報表失敗。", "error");
      }
    }
  }

  async function login(loginId, password) {
    if (config.demoMode) {
      const users = getDemoData().users;
      const user = users.find((item) => item.loginId === loginId && item.password === password && item.status === "active");
      if (!user) throw new Error("帳號或密碼錯誤。");
      return {
        token: `demo-token-${user.userId}`,
        user: {
          userId: user.userId,
          displayName: user.displayName,
          role: user.role,
          isCreator: Boolean(user.isCreator)
        }
      };
    }

    const response = await apiRequest("login", { loginId, password });
    return response.data;
  }

  async function fetchProducts() {
    if (config.demoMode) {
      return (getDemoData().products || []).map((product) => normalizeProductRecord(product));
    }
    const response = await apiRequest("getProducts");
    return (response.data.products || []).map((product) => normalizeProductRecord(product));
  }

  async function fetchCreators() {
    if (config.demoMode) {
      return getDemoData().users
        .filter((user) => user.isCreator)
        .map((user) => ({
          userId: user.userId,
          displayName: user.displayName
        }));
    }
    const response = await apiRequest("getCreators", {}, true);
    return response.data.creators || [];
  }

  async function upsertProduct(payload) {
    if (config.demoMode) {
      const data = getDemoData();
      const now = new Date().toISOString();
      const session = getSession();
      if (!canManageProducts(session)) {
        throw new Error("此帳號不是創作者，無法新增或編輯作品。");
      }
      if (payload.productId) {
        const current = data.products.find((product) => product.productId === payload.productId);
        if (!current) throw new Error("作品不存在。");
        if (session?.user?.role !== "super_admin" && current.creatorId !== session?.user?.userId) {
          throw new Error("只能編輯自己的作品。");
        }
        const normalized = normalizeProductPayload(payload, data.products, payload.productId);
        Object.assign(current, normalized, { updatedAt: now });
        setDemoData(data);
        return { productId: current.productId, name: current.name };
      } else {
        const normalized = normalizeProductPayload(payload, data.products);
        const created = {
          productId: createId("P"),
          createdAt: now,
          updatedAt: now,
          ...normalized
        };
        data.products.unshift(created);
        setDemoData(data);
        return { productId: created.productId, name: created.name };
      }
    }

    const response = await apiRequest("upsertProduct", payload, true);
    return response.data;
  }

  async function importWorks(rows, creators) {
    const session = getSession();
    const normalizedRows = rows.map((row) => normalizeImportedWork(row, session, creators));
    if (config.demoMode) {
      const data = getDemoData();
      const now = new Date().toISOString();
      normalizedRows.forEach((row) => {
        const normalized = normalizeProductPayload(row, data.products);
        data.products.unshift({
          productId: createId("P"),
          createdAt: now,
          updatedAt: now,
          ...normalized
        });
      });
      setDemoData(data);
      return { createdCount: normalizedRows.length };
    }

    const response = await apiRequest("importWorks", { rows: normalizedRows }, true);
    return response.data;
  }

  async function createOrder(payload) {
    if (config.demoMode) {
      const data = getDemoData();
      const now = new Date().toISOString();
      const customerId = payload.customer.name || payload.customer.phone || payload.customer.address ? createId("C") : "";
      if (customerId) {
        data.customers.unshift({
          customerId,
          name: payload.customer.name,
          phone: payload.customer.phone,
          address: payload.customer.address,
          note: payload.remarks,
          createdAt: now
        });
      }

      const items = payload.items.map((entry) => {
        const product = data.products.find((item) => item.productId === entry.productId);
        if (!product) throw new Error("找不到作品。");
        if (getProductSalesStatus(product) !== "active") throw new Error(`作品 ${product.name} 目前不可售。`);
        if (Number(product.stockQty) < Number(entry.qty)) throw new Error(`作品 ${product.name} 已售出。`);
        product.stockQty = Number(product.stockQty) - Number(entry.qty);
        product.soldQty = Number(product.soldQty) + Number(entry.qty);
        product.status = normalizeProductStatus(product.status, product.stockQty, product.soldQty);
        product.updatedAt = now;
        return {
          orderItemId: createId("OI"),
          productId: product.productId,
          creatorId: product.creatorId,
          creatorName: product.creatorName,
          productNameSnapshot: product.name,
          unitPriceSnapshot: Number(product.price),
          qty: Number(entry.qty),
          subtotal: Number(product.price) * Number(entry.qty)
        };
      });

      const orderId = createId("O");
      const order = {
        orderId,
        orderDate: now.slice(0, 10),
        customerId,
        customerName: payload.customer.name,
        paymentMethod: payload.paymentMethod,
        orderStatus: payload.orderStatus,
        totalAmount: items.reduce((sum, item) => sum + item.subtotal, 0),
        closingStatus: "open",
        remarks: payload.remarks,
        createdBy: getSession()?.user?.displayName || "Demo Staff",
        createdAt: now,
        updatedAt: now,
        isClosed: false,
        items
      };

      data.orders.unshift(order);
      items.forEach((item) => {
        data.inventoryLogs.unshift({
          logId: createId("L"),
          productId: item.productId,
          actionType: "sale",
          qtyChange: -item.qty,
          relatedOrderId: orderId,
          operator: order.createdBy,
          createdAt: now
        });
      });
      setDemoData(data);
      return order;
    }

    const response = await apiRequest("createOrder", payload, true);
    return response.data.order;
  }

  async function fetchDashboardSummary() {
    if (config.demoMode) {
      const data = getDemoData();
      const today = todayString();
      const products = (data.products || []).map((product) => normalizeProductRecord(product));
        return {
          productsCount: products.length,
          creatorsCount: new Set(products.map((product) => product.creatorId).filter(Boolean)).size,
          totalStock: products.reduce((sum, product) => sum + Number(product.stockQty || 0), 0),
          totalSold: products.reduce((sum, product) => sum + Number(product.soldQty || 0), 0),
        todayRevenue: data.orders
          .filter((order) => order.orderDate === today && order.orderStatus !== "cancelled")
          .reduce((sum, order) => sum + Number(order.totalAmount || 0), 0),
        products
      };
    }

    const response = await apiRequest("getDashboardSummary");
    return {
      ...response.data,
      products: (response.data.products || []).map((product) => normalizeProductRecord(product))
    };
  }

  async function fetchDailyReport(reportDate) {
    if (config.demoMode) {
      const data = getDemoData();
      const orders = data.orders.filter((order) => order.orderDate === reportDate);
      const summary = summarizeOrders(orders);
      const closing = data.dailyClosing.find((entry) => entry.closingDate === reportDate);
      return {
        ...summary,
        orders,
        creatorSales: summarizeCreatorSales(orders.flatMap((order) => order.items || [])),
        isClosed: Boolean(closing)
      };
    }

    const response = await apiRequest("getDailyReport", { reportDate }, true);
    return response.data;
  }

  async function closeDay(reportDate) {
    if (config.demoMode) {
      const data = getDemoData();
      const existing = data.dailyClosing.find((entry) => entry.closingDate === reportDate);
      if (existing) throw new Error("此日期已完成日結。");
      const orders = data.orders.filter((order) => order.orderDate === reportDate);
      const summary = summarizeOrders(orders);
      const record = {
        closingId: createId("DC"),
        closingDate: reportDate,
        totalOrders: summary.totalOrders,
        totalAmount: summary.totalAmount,
        cashAmount: summary.cashAmount,
        transferAmount: summary.transferAmount,
        codAmount: summary.codAmount,
        closedBy: getSession()?.user?.displayName || "Demo Admin",
        closedAt: new Date().toISOString(),
        status: "closed"
      };
      data.dailyClosing.unshift(record);
      data.orders.forEach((order) => {
        if (order.orderDate === reportDate) {
          order.isClosed = true;
          order.closingStatus = "closed";
        }
      });
      setDemoData(data);
      return { date: reportDate };
    }

    const response = await apiRequest("runClosing", { reportDate }, true);
    return response.data;
  }

  async function apiRequest(action, payload, requiresAuth) {
    if (!config.apiBaseUrl || config.apiBaseUrl.includes("REPLACE_WITH_YOUR_DEPLOYMENT")) {
      throw new Error("請先在 frontend/assets/config.js 設定 GAS Web App URL。");
    }

    const session = getSession();
    const requestBody = {
      action,
      ...(payload || {})
    };

    if (requiresAuth) {
      requestBody.token = session?.token;
    }

    const response = await fetch(config.apiBaseUrl, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(requestBody)
    });
    const data = await response.json();
    if (!response.ok || !data.success) {
      throw new Error(data.message || "API request failed.");
    }
    return data;
  }

  function guardAuth() {
    const page = document.body.dataset.page;
    const session = getSession();
    if (page === "dashboard" && config.publicDashboard && !session?.token) {
      return;
    }
    if (!session?.token) {
      window.location.href = "login.html";
      return;
    }
    const allowedRoles = PAGE_ACCESS[page];
    if (allowedRoles && allowedRoles.indexOf(session.user?.role) === -1) {
      window.location.href = getHomePageForRole(session.user?.role);
    }
  }

  function bindLogout() {
    const logoutButton = document.getElementById("logout-button");
    if (!logoutButton) return;
    if (!getSession()?.token) {
      logoutButton.hidden = true;
      return;
    }
    logoutButton.addEventListener("click", () => {
      localStorage.removeItem(config.sessionKey);
      window.location.href = "login.html";
    });
  }

  function saveSession(session) {
    localStorage.setItem(config.sessionKey, JSON.stringify(session));
  }

  function getSession() {
    const raw = localStorage.getItem(config.sessionKey);
    return raw ? JSON.parse(raw) : null;
  }

  function formatCurrency(value) {
    return new Intl.NumberFormat("zh-TW", {
      style: "currency",
      currency: config.currency || "TWD",
      maximumFractionDigits: 0
    }).format(Number(value || 0));
  }

  function formatDateTime(value) {
    if (!value) return "-";
    return new Intl.DateTimeFormat("zh-TW", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit"
    }).format(new Date(value));
  }

  function todayString() {
    const now = new Date();
    const offsetMs = now.getTimezoneOffset() * 60000;
    return new Date(now.getTime() - offsetMs).toISOString().slice(0, 10);
  }

  function setMessage(element, message, type) {
    if (!element) return;
    element.textContent = message || "";
    element.classList.remove("is-error", "is-success");
    if (type === "error") element.classList.add("is-error");
    if (type === "success") element.classList.add("is-success");
  }

  function summarizeOrders(orders) {
    return orders.reduce((summary, order) => {
      summary.totalOrders += 1;
      summary.totalAmount += Number(order.totalAmount || 0);
      if (order.paymentMethod === "cash") summary.cashAmount += Number(order.totalAmount || 0);
      if (order.paymentMethod === "bank_transfer") summary.transferAmount += Number(order.totalAmount || 0);
      if (order.paymentMethod === "cod") summary.codAmount += Number(order.totalAmount || 0);
      return summary;
    }, {
      totalOrders: 0,
      totalAmount: 0,
      cashAmount: 0,
      transferAmount: 0,
      codAmount: 0
    });
  }

  function ensureDemoSeed() {
    if (!config.demoMode) return;
    const currentVersion = localStorage.getItem(`${config.storageKey}-version`);
    if (currentVersion === config.demoDataVersion && localStorage.getItem(config.storageKey)) return;

    const now = new Date().toISOString();
    const demoData = {
      products: [
        {
          productId: "P001",
          creatorId: "U002",
          creatorName: "林創作者",
          name: "浮洲一號印",
          category: "朱文印",
          price: 3200,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("浮洲一號印", "林創作者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P002",
          creatorId: "U002",
          creatorName: "林創作者",
          name: "臨河印稿",
          category: "白文印",
          price: 3600,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("臨河印稿", "林創作者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P003",
          creatorId: "U002",
          creatorName: "林創作者",
          name: "石語",
          category: "閒章",
          price: 2800,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("石語", "林創作者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P004",
          creatorId: "U002",
          creatorName: "林創作者",
          name: "川流",
          category: "肖形印",
          price: 4100,
          stockQty: 1,
          soldQty: 1,
          status: "active",
          imageUrl: buildSealPlaceholder("川流", "林創作者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P005",
          creatorId: "U004",
          creatorName: "陳版畫家",
          name: "風起",
          category: "朱白文相間",
          price: 3500,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("風起", "陳版畫家"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P006",
          creatorId: "U004",
          creatorName: "陳版畫家",
          name: "未明",
          category: "白文印",
          price: 3300,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("未明", "陳版畫家"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P007",
          creatorId: "U004",
          creatorName: "陳版畫家",
          name: "歸舟",
          category: "朱文印",
          price: 3900,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("歸舟", "陳版畫家"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P008",
          creatorId: "U004",
          creatorName: "陳版畫家",
          name: "山房",
          category: "閒章",
          price: 3000,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("山房", "陳版畫家"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P009",
          creatorId: "U006",
          creatorName: "黃篆刻者",
          name: "霧中城",
          category: "肖形印",
          price: 4200,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("霧中城", "黃篆刻者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P010",
          creatorId: "U006",
          creatorName: "黃篆刻者",
          name: "河岸記",
          category: "白文印",
          price: 3400,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("河岸記", "黃篆刻者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P011",
          creatorId: "U006",
          creatorName: "黃篆刻者",
          name: "浮州",
          category: "朱文印",
          price: 4600,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("浮州", "黃篆刻者"),
          createdAt: now,
          updatedAt: now
        },
        {
          productId: "P012",
          creatorId: "U006",
          creatorName: "黃篆刻者",
          name: "石室",
          category: "閒章",
          price: 3100,
          stockQty: 1,
          soldQty: 0,
          status: "active",
          imageUrl: buildSealPlaceholder("石室", "黃篆刻者"),
          createdAt: now,
          updatedAt: now
        }
      ],
      orders: [
        {
          orderId: "O20260414001",
          orderDate: todayString(),
          customerId: "C001",
          customerName: "王小美",
          paymentMethod: "cash",
          orderStatus: "completed",
          totalAmount: 4100,
          closingStatus: "open",
          remarks: "",
          createdBy: "Demo Admin",
          createdAt: now,
          updatedAt: now,
          isClosed: false,
          items: [
            { orderItemId: "OI001", productId: "P004", creatorId: "U002", creatorName: "林創作者", productNameSnapshot: "川流", unitPriceSnapshot: 4100, qty: 1, subtotal: 4100 }
          ]
        }
      ],
      customers: [
        {
          customerId: "C001",
          name: "王小美",
          phone: "0912000000",
          address: "台北市中正區範例路 1 號",
          note: "",
          createdAt: now
        }
      ],
      users: [
        { userId: "U001", loginId: "admin", password: "admin123", displayName: "主辦管理員", role: "super_admin", status: "active", isCreator: false },
        { userId: "U002", loginId: "creator", password: "creator123", displayName: "林創作者", role: "staff", status: "active", isCreator: true },
        { userId: "U003", loginId: "staff", password: "staff123", displayName: "現場工作人員", role: "staff", status: "active", isCreator: false },
        { userId: "U004", loginId: "artist2", password: "artist123", displayName: "陳版畫家", role: "staff", status: "active", isCreator: true },
        { userId: "U005", loginId: "viewer", password: "viewer123", displayName: "儀表板查看者", role: "viewer", status: "active", isCreator: false },
        { userId: "U006", loginId: "artist3", password: "artist3123", displayName: "黃篆刻者", role: "staff", status: "active", isCreator: true }
      ],
      dailyClosing: [],
      inventoryLogs: []
    };

    demoData.products = demoData.products.map((product, index) => buildDemoProduct(product, index));

    localStorage.setItem(config.storageKey, JSON.stringify(demoData));
    localStorage.setItem(`${config.storageKey}-version`, config.demoDataVersion || "1");
  }

  function getDemoData() {
    return JSON.parse(localStorage.getItem(config.storageKey) || "{}");
  }

  function setDemoData(data) {
    localStorage.setItem(config.storageKey, JSON.stringify(data));
  }

  function buildDemoProduct(product, index) {
    const demoSizes = ["50*50", "48*48", "45*45", "52*52", "46*46", "44*44", "51*51", "47*47", "53*53", "49*49", "54*54", "43*43"];
    return normalizeProductRecord({
      ...product,
      sizeMm: product.sizeMm || demoSizes[index] || "50*50",
      imageRef: product.imageRef || `demo-seal-${String(index + 1).padStart(3, "0")}.jpg`
    });
  }

  function createId(prefix) {
    return `${prefix}${Date.now()}${Math.floor(Math.random() * 1000)}`;
  }

  function getHomePageForRole(role) {
    return role === "viewer" ? "dashboard.html" : "index.html";
  }

  function canManageProducts(session) {
    return session?.user?.role === "super_admin" || session?.user?.isCreator;
  }

  function resolveCreatorAssignment(session, formData, creators) {
    if (session?.user?.role === "super_admin") {
      const creatorId = String(formData.get("creatorSelect") || "").trim();
      const matched = creators.find((creator) => creator.userId === creatorId);
      if (!matched) {
        throw new Error("請選擇商品所屬創作者。");
      }
      return {
        creatorId: matched.userId,
        creatorName: matched.displayName
      };
    }

    if (!session?.user?.isCreator) {
      throw new Error("此帳號不是創作者，無法新增作品。");
    }

    return {
      creatorId: session.user.userId,
      creatorName: session.user.displayName
    };
  }

  function getCreatorOptions(creators) {
    return ['<option value="">請選擇創作者</option>'].concat(creators.map((creator) => (
      `<option value="${escapeHtml(creator.userId)}">${escapeHtml(creator.displayName)}</option>`
    ))).join("");
  }

  function normalizeProductRecord(product) {
    const normalized = { ...product };
    normalized.sizeMm = String(product.sizeMm || product.size_mm || "").trim();
    normalized.imageRef = String(product.imageRef || product.image_ref || product.image_url || product.imageUrl || "").trim();
    normalized.stockQty = Number(product.stockQty ?? product.stock_qty ?? 1);
    normalized.soldQty = Number(product.soldQty ?? product.sold_qty ?? 0);
    normalized.status = normalizeProductStatus(product.status, normalized.stockQty, normalized.soldQty);
    return normalized;
  }

  function normalizeProductPayload(payload, existingProducts, productId = "") {
    const soldQty = Number(payload.soldQty || 0);
    const stockQty = 1;
    return {
      creatorId: payload.creatorId,
      creatorName: payload.creatorName,
      name: buildUniqueWorkName(String(payload.name || "").trim(), existingProducts, productId),
      sizeMm: normalizeSizeMmInput(payload.sizeMm),
      price: normalizePriceInput(payload.price, "作品售價"),
      stockQty,
      soldQty,
      status: normalizeProductStatus(payload.status, stockQty, soldQty),
      imageRef: String(payload.imageRef || "").trim()
    };
  }

  function getProductSalesStatus(product) {
    const rawStatus = String(product?.status || "").trim();
    const stockQty = Number(product?.stockQty || 0);
    if (rawStatus === "inactive") return "inactive";
    if (rawStatus === "sold_out" || stockQty < 1) return "sold_out";
    return "active";
  }

  function compareProductsForPos(left, right) {
    const statusRank = { active: 0, sold_out: 1, inactive: 2 };
    const statusDiff = (statusRank[getProductSalesStatus(left)] ?? 9) - (statusRank[getProductSalesStatus(right)] ?? 9);
    if (statusDiff !== 0) return statusDiff;
    const creatorDiff = String(left.creatorName || "").localeCompare(String(right.creatorName || ""), "zh-Hant");
    if (creatorDiff !== 0) return creatorDiff;
    return String(left.name || "").localeCompare(String(right.name || ""), "zh-Hant");
  }

  function compareProductsForAdmin(left, right) {
    const creatorDiff = String(left.creatorName || "").localeCompare(String(right.creatorName || ""), "zh-Hant");
    if (creatorDiff !== 0) return creatorDiff;
    return String(left.name || "").localeCompare(String(right.name || ""), "zh-Hant");
  }

  function buildUniqueWorkName(baseName, existingProducts, excludeProductId = "") {
    const normalizedBase = String(baseName || "").trim();
    if (!normalizedBase) {
      throw new Error("作品名稱不可空白。");
    }
    const usedNames = new Set(
      (existingProducts || [])
        .filter((product) => (product.productId || "") !== excludeProductId)
        .map((product) => String(product.name || "").trim())
        .filter(Boolean)
    );
    if (!usedNames.has(normalizedBase)) {
      return normalizedBase;
    }
    let suffix = 1;
    let candidate = `${normalizedBase}${suffix}`;
    while (usedNames.has(candidate)) {
      suffix += 1;
      candidate = `${normalizedBase}${suffix}`;
    }
    return candidate;
  }

  function normalizeSizeMmInput(value) {
    const normalized = String(value || "")
      .trim()
      .replace(/\s+/g, "")
      .replace(/mm/ig, "")
      .replace(/[xX×]/g, "*");
    if (!normalized) {
      throw new Error("作品尺寸不可空白。");
    }
    if (!/^\d+(\.\d+)?\*\d+(\.\d+)?$/.test(normalized)) {
      throw new Error("作品尺寸格式須為 mm*mm，例如 50*50。");
    }
    return normalized;
  }

  function normalizePriceInput(value, label) {
    const numberValue = Number(value);
    if (!Number.isFinite(numberValue) || numberValue < 0) {
      throw new Error(`${label}格式不正確。`);
    }
    return numberValue;
  }

  function normalizeProductStatus(status, stockQty, soldQty) {
    const normalized = String(status || "").trim().toLowerCase();
    if (normalized === "inactive" || normalized === "下架") return "inactive";
    if (normalized === "sold_out" || normalized === "售完") return "sold_out";
    if (Number(stockQty || 0) - Number(soldQty || 0) <= 0) return "sold_out";
    return "active";
  }

  function formatPosPrice(value) {
    return `NTD ${Number(value || 0).toLocaleString("zh-TW")}元`;
  }

  function summarizeCreatorSales(items) {
    const map = new Map();
    items.forEach((item) => {
      const key = item.creatorId || item.creatorName || "unknown";
      const current = map.get(key) || {
        creatorId: item.creatorId || "",
        creatorName: item.creatorName || "未指定",
        qty: 0,
        amount: 0
      };
      current.qty += Number(item.qty || 0);
      current.amount += Number(item.subtotal || 0);
      map.set(key, current);
    });
    return Array.from(map.values()).sort((a, b) => b.amount - a.amount);
  }

  async function parseImportFile(file) {
    if (!window.XLSX) {
      throw new Error("匯入元件尚未載入完成。");
    }
    const buffer = await file.arrayBuffer();
    const workbook = window.XLSX.read(buffer, { type: "array" });
    const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
    const rows = window.XLSX.utils.sheet_to_json(firstSheet, { defval: "" });
    if (!rows.length) {
      throw new Error("匯入檔案沒有資料。");
    }
    return rows;
  }

  function normalizeImportedWork(row, session, creators) {
    const creatorIdRaw = readImportValue(row, ["creator_id", "創作者ID", "creatorId"]);
    const creatorNameRaw = readImportValue(row, ["creator_name", "創作者", "creator", "creatorName"]);
    const name = String(readImportValue(row, ["name", "作品名稱", "作品"]) || "").trim();
    const sizeMm = normalizeSizeMmInput(readImportValue(row, ["size_mm", "作品尺寸", "尺寸", "sizeMm"]));
    const priceValue = normalizePriceInput(readImportValue(row, ["price", "售價", "價格"]), "作品售價");
    const imageRef = String(readImportValue(row, ["image_ref", "圖片參照", "圖片檔名", "imageRef", "image_url", "圖片網址", "imageUrl"]) || "").trim();
    const status = String(readImportValue(row, ["status", "狀態"]) || "active").trim() || "active";

    if (!name) {
      throw new Error("匯入資料缺少作品名稱。");
    }

    let creator = null;
    if (session?.user?.role === "super_admin") {
      creator = creators.find((item) => item.userId === String(creatorIdRaw || "").trim())
        || creators.find((item) => item.displayName === String(creatorNameRaw || "").trim());
      if (!creator) {
        throw new Error(`作品 ${name} 找不到對應創作者。`);
      }
    } else if (session?.user?.isCreator) {
      creator = {
        userId: session.user.userId,
        displayName: session.user.displayName
      };
    } else {
      throw new Error("此帳號不是創作者，無法匯入作品。");
    }

    return {
      creatorId: creator.userId,
      creatorName: creator.displayName,
      name,
      sizeMm,
      price: priceValue,
      stockQty: 1,
      soldQty: 0,
      status: normalizeProductStatus(status, 1, 0),
      imageRef
    };
  }

  function readImportValue(row, keys) {
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(row, key)) {
        return row[key];
      }
    }
    return "";
  }

  function buildSealPlaceholder(workName, creatorName) {
    const safeWork = escapeHtml(workName);
    const safeCreator = escapeHtml(creatorName);
    const svg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="800" height="520" viewBox="0 0 800 520">
        <rect width="800" height="520" fill="#f6efe5"/>
        <rect x="64" y="44" width="672" height="432" rx="28" fill="#fbf6ef" stroke="#d7bea7" stroke-width="4"/>
        <rect x="118" y="92" width="180" height="180" rx="18" fill="#8c2f2e"/>
        <text x="208" y="206" text-anchor="middle" font-size="88" font-family="Noto Serif TC, serif" fill="#fff6ee">印</text>
        <text x="118" y="334" font-size="34" font-family="Noto Serif TC, serif" fill="#271d18">${safeWork}</text>
        <text x="118" y="384" font-size="24" font-family="sans-serif" fill="#6f5b4f">${safeCreator}</text>
        <text x="118" y="430" font-size="22" font-family="sans-serif" fill="#8c2f2e">印章作品示意</text>
      </svg>
    `.trim();
    return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }
})();


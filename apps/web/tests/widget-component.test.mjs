import assert from "node:assert/strict";
import test from "node:test";

test("widget registration and initialization", async (t) => {
  const registry = new Map();

  const names = [
    "HTMLElement",
    "customElements",
    "kenriEvaluate",
  ];

  const originals = new Map(
    names.map((name) => [
      name,
      Object.getOwnPropertyDescriptor(
        globalThis,
        name,
      ),
    ]),
  );

  try {
    globalThis.HTMLElement = class {
      isConnected = true;

      attachShadow(options) {
        this.shadowOptions = options;

        this.shadowRoot = {
          replaceChildren() {},
        };

        return this.shadowRoot;
      }
    };

    globalThis.customElements = {
      get(name) {
        return registry.get(name);
      },

      define(name, constructor) {
        assert.equal(registry.has(name), false);
        registry.set(name, constructor);
      },
    };

    // Stub the already initialized local WASM evaluator.
    globalThis.kenriEvaluate = () =>
      JSON.stringify({
        outcome: "eligible",
        criteria: [],
        missing_inputs: [],
      });

    const { KenriCheck } = await import(
      "../../../packages/sdk-ts/widget/kenri-check.mjs"
    );

    function fixture(reviewDue) {
      return {
        rulepack_spec: {
          id: "example.widget",
          status: "reviewed",
          inputs: [
            {
              id: "age",
              type: "int",
            },
          ],
        },

        review_due: reviewDue,

        questions_spec: {
          age: {
            label: "Your age",
            min: 0,
          },
        },
      };
    }

    async function initializeWidget(config) {
      const widget = new KenriCheck();

      widget.isConnected = false;

      const messages = [];
      let renderCount = 0;

      // Observe actual initialization behaviour
      // without requiring a browser DOM.
      widget.showMessage = (
        message,
        error = false,
      ) => {
        messages.push({ message, error });
      };

      widget.render = () => {
        renderCount++;
      };

      widget.config = config;
      widget.isConnected = true;

      await widget.initialize();

      return {
        widget,
        messages,
        renderCount,
      };
    }

    await t.test(
      "registers its custom element",
      () => {
        assert.equal(
          registry.get("kenri-check"),
          KenriCheck,
        );

        const widget = new KenriCheck();

        assert.deepEqual(
          widget.shadowOptions,
          { mode: "open" },
        );

        assert.equal(widget.config, null);
      },
    );

    await t.test(
      "initializes with a valid future review deadline",
      async () => {
        const result = await initializeWidget(
          fixture("2099-12-31"),
        );

        assert.equal(
          result.renderCount,
          1,
          "Valid configuration must reach render()",
        );

        assert.equal(
          result.messages.some(
            ({ error }) => error,
          ),
          false,
          "Initialization must not display an error",
        );
      },
    );

    await t.test(
      "blocks initialization after the review deadline",
      async () => {
        const result = await initializeWidget(
          fixture("2000-01-01"),
        );

        assert.equal(result.renderCount, 0);

        assert.ok(
          result.messages.some(
            ({ message, error }) =>
              error &&
              /due for review/i.test(message),
          ),
          "Expired rulepack must display a review warning",
        );
      },
    );

    await t.test(
      "rejects configuration without a review deadline",
      () => {
        const widget = new KenriCheck();

        widget.isConnected = false;

        const messages = [];

        widget.showMessage = (
          message,
          error = false,
        ) => {
          messages.push({ message, error });
        };

        const config = fixture("2099-12-31");

        delete config.review_due;

        widget.config = config;

        assert.equal(widget.config, null);

        assert.ok(
          messages.some(
            ({ message, error }) =>
              error &&
              /invalid.*configuration/i.test(message),
          ),
        );
      },
    );

    await t.test(
      "renderQuestion renders dedicated controls for enum, decimal, string, text, and list inputs",
      async () => {
        const origDocument = globalThis.document;
        function makeNode(tag) {
          return {
            tagName: tag.toUpperCase(),
            attributes: {},
            children: [],
            setAttribute(k, v) {
              this.attributes[k] = v;
            },
            append(...nodes) {
              this.children.push(...nodes);
            },
          };
        }
        globalThis.document = {
          createElement: (tag) => makeNode(tag),
        };
        try {
          const { collectAnswers } = await import(
            "../../../packages/sdk-ts/widget/checker-core.mjs"
          );
          const widget = new KenriCheck();
          const config = {
            rulepack_spec: {
              id: "example.controls",
              status: "reviewed",
              review_by: "2099-12-31",
              inputs: [
                { id: "tier", type: "enum", values: ["basic", "plus"] },
                { id: "gpa", type: "decimal" },
                { id: "city", type: "string" },
                { id: "notes", type: "text" },
                { id: "tags", type: "list<string>" },
              ],
            },
            questions_spec: {
              tier: { label: "Tier" },
              gpa: { label: "GPA", min: 0.5, max: 4.5 },
              city: { label: "City" },
              notes: { label: "Notes" },
              tags: { label: "Tags" },
            },
          };
          const rendered = config.rulepack_spec.inputs.map((inp, idx) =>
            widget.renderQuestion(inp, config.questions_spec[inp.id], idx),
          );
          const controls = rendered.map((group) => group.children.at(-1));
          assert.equal(controls[0].tagName, "SELECT");
          assert.deepEqual(
            controls[0].children.map((opt) => opt.attributes.value),
            ["", "basic", "plus"],
          );
          assert.equal(controls[1].tagName, "INPUT");
          assert.equal(controls[1].attributes.type, "number");
          assert.equal(controls[1].attributes.step, "any");
          assert.equal(controls[2].tagName, "INPUT");
          assert.equal(controls[2].attributes.type, "text");
          assert.equal(controls[3].tagName, "TEXTAREA");
          assert.equal(controls[4].tagName, "INPUT");
          assert.equal(controls[4].attributes.type, "text");

          // Verify rendered field names align cleanly with collectAnswers(FormData)
          const form = new FormData();
          form.set(controls[0].attributes.name, "plus");
          form.set(controls[1].attributes.name, "3.75");
          form.set(controls[2].attributes.name, "Delhi");
          form.set(controls[3].attributes.name, "Multi-line notes");
          form.set(controls[4].attributes.name, "a, b");
          const collected = collectAnswers(config, form);
          assert.deepEqual(
            { ...collected },
            {
              tier: "plus",
              gpa: 3.75,
              city: "Delhi",
              notes: "Multi-line notes",
              tags: ["a", "b"],
            },
          );
        } finally {
          if (origDocument === undefined) delete globalThis.document;
          else globalThis.document = origDocument;
        }
      },
    );
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) {
        Object.defineProperty(
          globalThis,
          name,
          descriptor,
        );
      } else {
        delete globalThis[name];
      }
    }
  }
});
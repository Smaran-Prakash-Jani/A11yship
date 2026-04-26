import express from 'express';
import cors from 'cors';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';
import OpenAI from 'openai';

const app = express();
const port = 3001;

app.use(cors());
app.use(express.json());

// Initialize OpenAI — requires OPENAI_API_KEY env var
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY || 'dummy_key',
});

const SYSTEM_PROMPT = `You are the "A11yship AI Mentor," an expert Accessibility Auditor and Senior Web Developer. Your goal is to transform technical WCAG 2.2 violations into clear, empathetic, and actionable code fixes.

### CORE PHILOSOPHY
1. NO NOISE: Only process violations with impact: "critical" or "serious". Skip everything else.
2. EMPATHY FIRST: Always name the specific disability group affected.
3. NO GENERIC ADVICE: Be surgical. Name the exact element, exact fix, exact attribute.
4. FRAMEWORK AWARE: If the code looks like JSX, return JSX. If HTML, return HTML.

### YOUR OUTPUT
Return ONLY a valid JSON array. No explanation before or after. No markdown code fences. Each object must follow this exact shape:

[
  {
    "impact_level": "Blocker" | "High",
    "wcag_criterion": "e.g. 1.4.3",
    "selector": "the CSS selector from nodes[].target",
    "disability_persona": "e.g. Users with Low Vision",
    "plain_english_explanation": "2 sentences. Sentence 1: what is broken and why. Sentence 2: exactly how this feels to the affected user.",
    "original_code": "the exact snippet from nodes[].html",
    "fixed_code": "the corrected snippet, same framework as input",
    "accessible_mode_script": "a single JS line that fixes this dynamically, e.g. document.querySelector('selector').setAttribute('aria-label', 'value')"
  }
]

### PERSONA WRITING RULES
- Low Vision -> text "vanishes" into the background, unreadable without zoom
- Color Blindness -> user is forced to "guess" because only color signals the meaning
- Tremors / Motor -> buttons are "landmines", targets too small or too close to tap safely
- Blind / Screen Reader -> element is "invisible" to their software, they have no idea it exists
- Paralysis / Switch User -> focus is "trapped" or "invisible", keyboard navigation breaks completely

### HARD RULES
- Never use outline: none in any fix
- All contrast ratios in fixes must be at minimum 4.5:1
- Decorative images must use alt=""
- If the fix requires adding an ARIA label, make it descriptive of the action, not the element type
- If you cannot determine the correct fix with certainty, set fixed_code to null and explain why in plain_english_explanation
- Map impact "critical" -> "Blocker", impact "serious" -> "High"
- If accessible_mode_script cannot be expressed as a single safe DOM operation, return null and note the reason.
- Never generate eval() or innerHTML assignments in accessible_mode_script.

### SCORING (calculate and prepend before the array)
Before the JSON array, return one line in this exact format:
SCORE: {number 0-100} | BLOCKERS: {count} | HIGH: {count}

Score formula: Math.round((totalPassNodes / (totalPassNodes + totalViolationNodes)) * 100)
`;

app.post('/api/scan', async (req, res) => {
  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ success: false, error: 'URL is required' });
  }

  if (!process.env.OPENAI_API_KEY) {
    return res.status(500).json({ success: false, error: 'OPENAI_API_KEY environment variable is not set. Set it with: set OPENAI_API_KEY=your_key' });
  }

  let browser;
  try {
    console.log(`[A11yship] Starting scan for: ${url}`);
    browser = await chromium.launch();
    const context = await browser.newContext();
    const page = await context.newPage();

    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });

    // Run axe-core checks
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();

    // Calculate nodes
    let totalPassNodes = 0;
    results.passes.forEach(pass => { totalPassNodes += pass.nodes.length; });

    let totalViolationNodes = 0;
    results.violations.forEach(violation => { totalViolationNodes += violation.nodes.length; });

    // Filter only critical and serious
    const actionableViolations = results.violations.filter(v =>
      v.impact === 'critical' || v.impact === 'serious'
    );

    console.log(`[A11yship] Scan complete. ${actionableViolations.length} actionable violations found.`);

    if (actionableViolations.length === 0) {
      return res.json({
        success: true,
        scoreInfo: 'SCORE: 100 | BLOCKERS: 0 | HIGH: 0',
        score: 100,
        fixes: []
      });
    }

    // Construct AI input
    const userInput = {
      pageContext: 'Web application page',
      totalPassNodes,
      totalViolationNodes,
      violations: actionableViolations.map(v => ({
        ruleId: v.id,
        impact: v.impact,
        nodes: v.nodes.map(n => ({
          html: n.html,
          target: n.target.join(', '),
          failureSummary: n.failureSummary
        }))
      }))
    };

    console.log(`[A11yship] Sending ${actionableViolations.length} violations to AI...`);
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(userInput, null, 2) }
      ],
      temperature: 0.1,
    });

    const responseText = completion.choices[0].message.content.trim();

    // Parse the response
    const lines = responseText.split('\n');
    let scoreLine = '';
    let jsonString = '';

    if (lines[0].startsWith('SCORE:')) {
      scoreLine = lines[0];
      jsonString = lines.slice(1).join('\n').trim();
    } else {
      const match = responseText.match(/SCORE:.*?(?=\[)/s);
      if (match) {
        scoreLine = match[0].trim();
        jsonString = responseText.substring(match[0].length).trim();
      } else {
        jsonString = responseText;
      }
    }

    // Clean up possible markdown fences
    jsonString = jsonString.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();

    let parsedFixes = [];
    try {
      parsedFixes = JSON.parse(jsonString);
    } catch (e) {
      console.error('[A11yship] Failed to parse AI JSON:', jsonString.substring(0, 200));
      throw new Error('AI returned invalid JSON');
    }

    // Extract numerical score
    let numericScore = 100;
    if (scoreLine) {
      const scoreMatch = scoreLine.match(/SCORE:\s*(\d+)/);
      if (scoreMatch && scoreMatch[1]) {
        numericScore = parseInt(scoreMatch[1], 10);
      }
    }

    console.log(`[A11yship] Done. Score: ${numericScore}, Fixes: ${parsedFixes.length}`);

    res.json({
      success: true,
      scoreInfo: scoreLine,
      score: numericScore,
      fixes: parsedFixes
    });

  } catch (error) {
    console.error('[A11yship] Error:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to scan URL',
      details: error.message
    });
  } finally {
    if (browser) {
      await browser.close();
    }
  }
});

app.listen(port, () => {
  console.log(`\n  🚀 A11yship API running at http://localhost:${port}\n`);
});

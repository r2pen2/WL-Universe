import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@testing-library/jest-dom"
import { ModelEditModal } from "../../../components/Modals"
import { WLEvent } from "../../../api/models.ts"
import { CmsManager } from "../../../api/cms.ts"

test("an admin sets an event's capacity and ticket price in the editor, and both are saved as numbers", async () => {
  CmsManager.configure({ site: "test-site", apiKey: "k", apiUrl: "https://cms.test" })
  // Never answers, so the editor doesn't go on to reload the page.
  global.fetch = jest.fn(() => new Promise(() => {}))
  const event = new WLEvent().fromFirestore({ id: "ev1", title: "Mahjong", status: "open", capacity: 16, ticketPrice: 20 })
  render(<ModelEditModal open setOpen={() => {}} model={event} />)

  const set = (label, value) => {
    const input = screen.getByText(label).parentElement.querySelector("input")
    fireEvent.change(input, { target: { value } })
    fireEvent.blur(input)
  }
  set("Capacity (spots)", "8")
  set(/^Ticket price in USD/, "37.5")
  fireEvent.click(screen.getByText("Save"))

  await waitFor(() => expect(global.fetch).toHaveBeenCalled())
  const body = JSON.parse(global.fetch.mock.calls[0][1].body)
  expect(body).toMatchObject({ collection: "events", documentId: "ev1", documentData: { title: "Mahjong", capacity: 8, ticketPrice: 37.5 } })
})
